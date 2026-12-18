-- The public read model's builder (build plan §6.5, ADR 0020). Hand-written; forward-only.
-- Every work write calls rebuild_work_document(id) in its own transaction; S11's cascade worker
-- calls it for the members of a changed collection; S6 may tune weights and facets with a
-- later migration (CREATE OR REPLACE). Year ranges come precomputed in works.year_start/end,
-- because EDTF parsing lives in @cdl/domain, not in SQL.

-- The non-null values of `field` in each element of a JSON array, in array order.
CREATE FUNCTION mods_field_values(items jsonb, field text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(item ->> field ORDER BY position) FILTER (WHERE item ->> field IS NOT NULL), '{}')
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(items) = 'array' THEN items ELSE '[]'::jsonb END)
    WITH ORDINALITY AS t(item, position)
$$;
--> statement-breakpoint

-- The elements of a JSON array of strings, in array order.
CREATE FUNCTION mods_strings(items jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(item ORDER BY position), '{}')
  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(items) = 'array' THEN items ELSE '[]'::jsonb END)
    WITH ORDINALITY AS t(item, position)
$$;
--> statement-breakpoint

-- Sorted distinct non-empty values, for facet columns.
CREATE FUNCTION facet_values(items text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(DISTINCT item ORDER BY item) FILTER (WHERE item <> ''), '{}')
  FROM unnest(items) AS item
$$;
--> statement-breakpoint

-- Display form of one titleInfo: "nonSort title: subTitle. partNumber. partName".
CREATE FUNCTION mods_title_text(title jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT concat_ws('. ',
    concat_ws(': ', concat_ws(' ', title ->> 'nonSort', title ->> 'title'), title ->> 'subTitle'),
    title ->> 'partNumber',
    title ->> 'partName')
$$;
--> statement-breakpoint

-- The primary title (the titleInfo without a type; the profile requires exactly one).
CREATE FUNCTION mods_display_title(mods jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT mods_title_text(title)
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(mods -> 'titleInfo') = 'array' THEN mods -> 'titleInfo' ELSE '[]'::jsonb END) AS title
  WHERE NOT title ? 'type'
  LIMIT 1
$$;
--> statement-breakpoint

-- Upserts work_documents for one work. Weights: A = titles and accession number; B = names,
-- subjects and genres; C = abstracts, notes, physical description, origin, identifiers, related
-- items and collection titles. Only published, public collections appear in the document.
CREATE FUNCTION rebuild_work_document(p_work_id uuid) RETURNS void
LANGUAGE sql VOLATILE
AS $$
  INSERT INTO work_documents AS d (
    work_id, doc, search, facet_subjects, facet_names, facet_genres, facet_languages,
    facet_collections, year_start, year_end, is_public, updated_at
  )
  SELECT
    w.id,
    jsonb_build_object(
      'id', w.id,
      'accessionNumber', w.accession_number,
      'title', mods_display_title(w.mods),
      'workType', w.work_type,
      'behavior', w.behavior,
      'visibility', w.visibility,
      'published', w.published,
      'representativeFileSetId', w.representative_file_set_id,
      'yearStart', w.year_start,
      'yearEnd', w.year_end,
      'collections', c.items,
      'mods', w.mods,
      'profileVersion', w.profile_version,
      'version', w.version,
      'updatedAt', w.updated_at
    ),
    setweight(to_tsvector('english', array_to_string(m.titles, ' ')), 'A')
      || setweight(to_tsvector('simple', w.accession_number), 'A')
      || setweight(to_tsvector('english', array_to_string(m.names || m.subjects || m.genres, ' ')), 'B')
      || setweight(to_tsvector('english', array_to_string(m.descriptive || c.titles, ' ')), 'C'),
    facet_values(m.subjects),
    facet_values(m.names),
    facet_values(m.genres),
    facet_values(mods_strings(w.mods -> 'language')),
    c.ids,
    w.year_start,
    w.year_end,
    w.published AND w.visibility = 'public',
    now()
  FROM works AS w
  CROSS JOIN LATERAL (
    SELECT
      ARRAY(
        SELECT mods_title_text(title)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.mods -> 'titleInfo') = 'array' THEN w.mods -> 'titleInfo' ELSE '[]'::jsonb END) AS title
      ) AS titles,
      mods_field_values(w.mods -> 'name', 'namePart') AS names,
      mods_field_values(w.mods -> 'subject', 'value') AS subjects,
      mods_field_values(w.mods -> 'genre', 'value') AS genres,
      mods_strings(w.mods -> 'abstract')
        || mods_field_values(w.mods -> 'note', 'value')
        || mods_strings(w.mods #> '{physicalDescription,extent}')
        || mods_field_values(w.mods #> '{physicalDescription,form}', 'value')
        || mods_strings(w.mods #> '{physicalDescription,note}')
        || mods_strings(w.mods #> '{originInfo,place}')
        || mods_strings(w.mods #> '{originInfo,publisher}')
        || mods_field_values(w.mods -> 'identifier', 'value')
        || mods_field_values(w.mods -> 'relatedItem', 'title') AS descriptive
  ) AS m
  CROSS JOIN LATERAL (
    SELECT
      coalesce(
        jsonb_agg(jsonb_build_object('id', col.id, 'slug', col.slug, 'title', col.title) ORDER BY col.title, col.id),
        '[]'::jsonb
      ) AS items,
      coalesce(array_agg(col.id::text ORDER BY col.id::text), '{}') AS ids,
      coalesce(array_agg(col.title ORDER BY col.title), '{}') AS titles
    FROM collection_works AS cw
    JOIN collections AS col ON col.id = cw.collection_id
    WHERE cw.work_id = w.id AND col.published AND col.visibility = 'public'
  ) AS c
  WHERE w.id = p_work_id
  ON CONFLICT (work_id) DO UPDATE SET
    doc = excluded.doc,
    search = excluded.search,
    facet_subjects = excluded.facet_subjects,
    facet_names = excluded.facet_names,
    facet_genres = excluded.facet_genres,
    facet_languages = excluded.facet_languages,
    facet_collections = excluded.facet_collections,
    year_start = excluded.year_start,
    year_end = excluded.year_end,
    is_public = excluded.is_public,
    updated_at = excluded.updated_at
$$;
