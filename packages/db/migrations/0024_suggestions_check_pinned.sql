-- Hand-written (ADR 0053, amended): the check suggestHeadings makes at read time, that a
-- suggested subject, place, name, genre or collection is still on a public document, reads the
-- facet's GIN index. Inline, `facet_x @> array[facet_key(s.value)]` has a value only known per
-- candidate, so the planner estimated 2,524 matches of demo's 500k documents and read
-- work_documents sequentially, expecting to stop early; for a heading on a few documents it read
-- most of the table, each of up to 24 candidates twice: /suggest?q=fol took 17 s, sm 14 s, pik
-- 8 s on demo (ADR 0048 found the same trap in the image search). This function runs without
-- sequential or plain index scans, which leaves the bitmap scan of the facet's GIN index: with
-- enable_seqscan off alone the planner reads work_documents_public_idx in order instead, every
-- public document again. A SET clause also keeps the function from being inlined.
CREATE FUNCTION public_document_has_heading(p_kind text, p_value text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE
SET enable_seqscan = off
SET enable_indexscan = off
AS $$
  SELECT CASE p_kind
    WHEN 'subject' THEN EXISTS (
      SELECT 1 FROM work_documents AS d
      WHERE d.is_public AND d.facet_subjects @> ARRAY[facet_key(p_value)])
    WHEN 'place' THEN EXISTS (
      SELECT 1 FROM work_documents AS d
      WHERE d.is_public AND d.facet_places @> ARRAY[facet_key(p_value)])
    WHEN 'name' THEN EXISTS (
      SELECT 1 FROM work_documents AS d
      WHERE d.is_public AND d.facet_names @> ARRAY[facet_key(p_value)])
    WHEN 'genre' THEN EXISTS (
      SELECT 1 FROM work_documents AS d
      WHERE d.is_public AND d.facet_genres @> ARRAY[facet_key(p_value)])
    WHEN 'collection' THEN EXISTS (
      SELECT 1 FROM work_documents AS d
      WHERE d.is_public AND d.facet_collections @> ARRAY[p_value])
    ELSE false
  END
$$;
