-- Search tuning (slice S6, ADR 0021). Hand-written; forward-only. Replaces migration 0003's
-- rebuild_work_document and rebuilds every document so existing works pick up the changes.

-- Accent-insensitive search: "Canon City" finds "Cañon City" and "Cañon" finds "Canon".
CREATE EXTENSION IF NOT EXISTS unaccent;
--> statement-breakpoint

-- English stemming after unaccent, for text; the search API parses queries with the same one.
CREATE TEXT SEARCH CONFIGURATION cdl_english (COPY = pg_catalog.english);
--> statement-breakpoint
ALTER TEXT SEARCH CONFIGURATION cdl_english
  ALTER MAPPING FOR hword, hword_part, word WITH unaccent, english_stem;
--> statement-breakpoint

-- No stemming or stop words, for identifiers.
CREATE TEXT SEARCH CONFIGURATION cdl_simple (COPY = pg_catalog.simple);
--> statement-breakpoint
ALTER TEXT SEARCH CONFIGURATION cdl_simple
  ALTER MAPPING FOR hword, hword_part, word WITH unaccent, simple;
--> statement-breakpoint

-- Identifiers such as COU-PH-0001 or "cou-letters-12" both as written and as the English
-- configuration parses queries (stemmed), so either form of query finds them.
CREATE FUNCTION identifier_tsvector(value text) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT to_tsvector('cdl_simple', value) || to_tsvector('cdl_english', value)
$$;
--> statement-breakpoint

-- Browse key of the primary title: no non-sorting article, unaccented, lowercase, without
-- leading punctuation (so "[Untitled]" sorts under u). Empty when there is no primary title.
CREATE FUNCTION mods_sort_title(mods jsonb) RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT coalesce(
    (
      SELECT regexp_replace(
        lower(unaccent(concat_ws(' ', title ->> 'title', title ->> 'subTitle', title ->> 'partNumber', title ->> 'partName'))),
        '^[^[:alnum:]]+', ''
      )
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(mods -> 'titleInfo') = 'array' THEN mods -> 'titleInfo' ELSE '[]'::jsonb END) AS title
      WHERE NOT title ? 'type'
      LIMIT 1
    ),
    ''
  )
$$;
--> statement-breakpoint

-- Upserts work_documents for one work. Weights (ts_rank's defaults: A 1.0, B 0.4, C 0.2,
-- D 0.1): A = titles and accession number; B = names, subjects and genres; C = abstracts,
-- origin (places, publishers), related item and collection titles; D = notes, physical
-- description and identifiers. Only published, public collections appear in the document.
CREATE OR REPLACE FUNCTION rebuild_work_document(p_work_id uuid) RETURNS void
LANGUAGE sql VOLATILE
AS $$
  INSERT INTO work_documents AS d (
    work_id, doc, search, facet_subjects, facet_names, facet_genres, facet_languages,
    facet_collections, year_start, year_end, is_public, title_sort, updated_at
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
    setweight(to_tsvector('cdl_english', array_to_string(m.titles, ' ')), 'A')
      || setweight(identifier_tsvector(w.accession_number), 'A')
      || setweight(to_tsvector('cdl_english', array_to_string(m.names || m.subjects || m.genres, ' ')), 'B')
      || setweight(to_tsvector('cdl_english', array_to_string(m.descriptive || c.titles, ' ')), 'C')
      || setweight(to_tsvector('cdl_english', array_to_string(m.notes, ' ')), 'D')
      || setweight(identifier_tsvector(array_to_string(m.identifiers, ' ')), 'D'),
    facet_values(m.subjects),
    facet_values(m.names),
    facet_values(m.genres),
    facet_values(mods_strings(w.mods -> 'language')),
    c.ids,
    w.year_start,
    w.year_end,
    w.published AND w.visibility = 'public',
    mods_sort_title(w.mods),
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
        || mods_strings(w.mods #> '{originInfo,place}')
        || mods_strings(w.mods #> '{originInfo,publisher}')
        || mods_field_values(w.mods -> 'relatedItem', 'title') AS descriptive,
      mods_field_values(w.mods -> 'note', 'value')
        || mods_strings(w.mods #> '{physicalDescription,extent}')
        || mods_field_values(w.mods #> '{physicalDescription,form}', 'value')
        || mods_strings(w.mods #> '{physicalDescription,note}') AS notes,
      mods_field_values(w.mods -> 'identifier', 'value') AS identifiers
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
    title_sort = excluded.title_sort,
    updated_at = excluded.updated_at
$$;
--> statement-breakpoint

SELECT rebuild_work_document(id) FROM works;
