-- Prefix search (search as you type). Hand-written; forward-only. Replaces migration 0005's
-- rebuild_work_document and rebuilds every document. A query's last word now matches as a
-- prefix (`wond` finds "wonderful"), but the document held only English stems ('wonder'), so a
-- fragment past the stem (`wonderf`) found nothing: text is now indexed both stemmed and as
-- written.

-- Text as both configurations parse it, each word's forms at the same positions (so phrases
-- match either form): cdl_english's stems and cdl_simple's unstemmed words, stop words included.
-- Lexemes the two share are stored once, so whole-word queries count each word once as before.
CREATE FUNCTION text_tsvector(value text) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT coalesce(
    string_agg(
      format('''%s'':%s', replace(replace(lexeme, '\', '\\'), '''', ''''''), array_to_string(positions, ',')),
      ' '
    ),
    ''
  )::tsvector
  FROM (
    SELECT lexeme, positions FROM unnest(to_tsvector('cdl_english', value))
    UNION ALL
    SELECT lexeme, positions FROM unnest(to_tsvector('cdl_simple', value))
  ) AS l
$$;
--> statement-breakpoint

-- Upserts work_documents for one work: 0005's function with text through text_tsvector.
-- Weights (ts_rank's defaults: A 1.0, B 0.4, C 0.2, D 0.1): A = titles and accession number;
-- B = names, subjects and genres; C = abstracts, origin (places, publishers), related item and
-- collection titles; D = notes, physical description and identifiers. Only published, public
-- collections appear in the document.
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
    setweight(text_tsvector(array_to_string(m.titles, ' ')), 'A')
      || setweight(identifier_tsvector(w.accession_number), 'A')
      || setweight(text_tsvector(array_to_string(m.names || m.subjects || m.genres, ' ')), 'B')
      || setweight(text_tsvector(array_to_string(m.descriptive || c.titles, ' ')), 'C')
      || setweight(text_tsvector(array_to_string(m.notes, ' ')), 'D')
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
