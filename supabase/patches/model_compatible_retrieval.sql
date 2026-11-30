-- Additive retrieval RPCs. Applied to production project evxweqaldnvmsvophuny on 2026-11-30.
-- Vector candidates are restricted to the query embedding model. Keyword candidates remain model-independent.
CREATE OR REPLACE FUNCTION public.search_knowledge_hybrid_compatible(
  p_embedding_model text,
  query_embedding extensions.vector,
  p_query text,
  p_knowledge_ids uuid[] DEFAULT NULL::uuid[],
  p_match_count integer DEFAULT 8
)
RETURNS TABLE(id uuid, video_id uuid, title text, content text, knowledge_type text, similarity double precision)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO ''
AS $function$
WITH params AS (
  SELECT pg_catalog.websearch_to_tsquery('simple'::regconfig, COALESCE(p_query, '')) AS tsq,
    GREATEST(1, LEAST(COALESCE(p_match_count, 8), 20)) AS wanted,
    GREATEST(4, LEAST(COALESCE(p_match_count, 8) * 4, 80)) AS candidate_count
),
vector_hits AS (
  SELECT ki.id, ki.video_id, ki.title, ki.content, ki.knowledge_type,
    (1 - (ki.embedding OPERATOR(extensions.<=>) query_embedding))::double precision AS raw_score,
    ROW_NUMBER() OVER (ORDER BY ki.embedding OPERATOR(extensions.<=>) query_embedding, ki.created_at DESC) AS rnk
  FROM public.knowledge_items ki CROSS JOIN params p
  WHERE p_embedding_model IS NOT NULL AND query_embedding IS NOT NULL
    AND ki.embedding IS NOT NULL AND ki.embedding_model = p_embedding_model
    AND ki.user_id = (SELECT auth.uid())
    AND (p_knowledge_ids IS NULL OR pg_catalog.cardinality(p_knowledge_ids) = 0 OR ki.id = ANY(p_knowledge_ids))
  ORDER BY ki.embedding OPERATOR(extensions.<=>) query_embedding, ki.created_at DESC
  LIMIT (SELECT candidate_count FROM params)
),
keyword_hits AS (
  SELECT ki.id, ki.video_id, ki.title, ki.content, ki.knowledge_type,
    pg_catalog.ts_rank_cd(
      pg_catalog.setweight(pg_catalog.to_tsvector('simple'::regconfig, COALESCE(ki.title, '')), 'A') ||
      pg_catalog.setweight(pg_catalog.to_tsvector('simple'::regconfig, COALESCE(ki.content, '')), 'B'), p.tsq, 32
    )::double precision AS raw_score,
    ROW_NUMBER() OVER (ORDER BY pg_catalog.ts_rank_cd(
      pg_catalog.setweight(pg_catalog.to_tsvector('simple'::regconfig, COALESCE(ki.title, '')), 'A') ||
      pg_catalog.setweight(pg_catalog.to_tsvector('simple'::regconfig, COALESCE(ki.content, '')), 'B'), p.tsq, 32
    ) DESC, ki.created_at DESC) AS rnk
  FROM public.knowledge_items ki CROSS JOIN params p
  WHERE pg_catalog.numnode(p.tsq) > 0 AND ki.user_id = (SELECT auth.uid())
    AND (p_knowledge_ids IS NULL OR pg_catalog.cardinality(p_knowledge_ids) = 0 OR ki.id = ANY(p_knowledge_ids))
    AND (pg_catalog.setweight(pg_catalog.to_tsvector('simple'::regconfig, COALESCE(ki.title, '')), 'A') ||
         pg_catalog.setweight(pg_catalog.to_tsvector('simple'::regconfig, COALESCE(ki.content, '')), 'B')) @@ p.tsq
  ORDER BY rnk LIMIT (SELECT candidate_count FROM params)
),
fused AS (
  SELECT h.id, h.video_id, h.title, h.content, h.knowledge_type,
    MAX(h.raw_score) AS best_score, SUM(1.0 / (50.0 + h.rnk)) AS rrf_score
  FROM (SELECT * FROM vector_hits UNION ALL SELECT * FROM keyword_hits) h
  GROUP BY h.id, h.video_id, h.title, h.content, h.knowledge_type
)
SELECT f.id, f.video_id, f.title, f.content, f.knowledge_type,
  (f.rrf_score + 0.05 * f.best_score)::double precision AS similarity
FROM fused f ORDER BY f.rrf_score DESC, f.best_score DESC
LIMIT (SELECT wanted FROM params);
$function$;

CREATE OR REPLACE FUNCTION public.search_transcript_hybrid_compatible(
  p_embedding_model text,
  query_embedding extensions.vector,
  p_query text,
  p_video_id uuid DEFAULT NULL::uuid,
  p_match_count integer DEFAULT 6
)
RETURNS TABLE(id uuid, video_id uuid, content text, start_seconds integer, end_seconds integer, similarity double precision)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO ''
AS $function$
WITH params AS (
  SELECT pg_catalog.websearch_to_tsquery('simple'::regconfig, COALESCE(p_query, '')) AS tsq,
    GREATEST(1, LEAST(COALESCE(p_match_count, 6), 20)) AS wanted,
    GREATEST(4, LEAST(COALESCE(p_match_count, 6) * 4, 80)) AS candidate_count
),
vector_hits AS (
  SELECT tc.id, tc.video_id, tc.content, tc.start_seconds, tc.end_seconds,
    (1 - (tc.embedding OPERATOR(extensions.<=>) query_embedding))::double precision AS raw_score,
    ROW_NUMBER() OVER (ORDER BY tc.embedding OPERATOR(extensions.<=>) query_embedding) AS rnk
  FROM public.transcript_chunks tc JOIN public.videos v ON v.id = tc.video_id
  WHERE p_embedding_model IS NOT NULL AND query_embedding IS NOT NULL
    AND tc.embedding IS NOT NULL AND tc.embedding_model = p_embedding_model
    AND v.user_id = (SELECT auth.uid()) AND (p_video_id IS NULL OR tc.video_id = p_video_id)
  ORDER BY tc.embedding OPERATOR(extensions.<=>) query_embedding
  LIMIT (SELECT candidate_count FROM params)
),
keyword_hits AS (
  SELECT tc.id, tc.video_id, tc.content, tc.start_seconds, tc.end_seconds,
    pg_catalog.ts_rank_cd(pg_catalog.to_tsvector('simple'::regconfig, COALESCE(tc.content, '')), p.tsq, 32)::double precision AS raw_score,
    ROW_NUMBER() OVER (ORDER BY pg_catalog.ts_rank_cd(pg_catalog.to_tsvector('simple'::regconfig, COALESCE(tc.content, '')), p.tsq, 32) DESC, tc.chunk_index ASC) AS rnk
  FROM public.transcript_chunks tc JOIN public.videos v ON v.id = tc.video_id CROSS JOIN params p
  WHERE pg_catalog.numnode(p.tsq) > 0 AND v.user_id = (SELECT auth.uid())
    AND (p_video_id IS NULL OR tc.video_id = p_video_id)
    AND pg_catalog.to_tsvector('simple'::regconfig, COALESCE(tc.content, '')) @@ p.tsq
  ORDER BY rnk LIMIT (SELECT candidate_count FROM params)
),
fused AS (
  SELECT h.id, h.video_id, h.content, h.start_seconds, h.end_seconds,
    MAX(h.raw_score) AS best_score, SUM(1.0 / (50.0 + h.rnk)) AS rrf_score
  FROM (SELECT * FROM vector_hits UNION ALL SELECT * FROM keyword_hits) h
  GROUP BY h.id, h.video_id, h.content, h.start_seconds, h.end_seconds
)
SELECT f.id, f.video_id, f.content, f.start_seconds, f.end_seconds,
  (f.rrf_score + 0.05 * f.best_score)::double precision AS similarity
FROM fused f ORDER BY f.rrf_score DESC, f.best_score DESC
LIMIT (SELECT wanted FROM params);
$function$;

REVOKE ALL ON FUNCTION public.search_knowledge_hybrid_compatible(text, extensions.vector, text, uuid[], integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_knowledge_hybrid_compatible(text, extensions.vector, text, uuid[], integer) TO authenticated;
REVOKE ALL ON FUNCTION public.search_transcript_hybrid_compatible(text, extensions.vector, text, uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_transcript_hybrid_compatible(text, extensions.vector, text, uuid, integer) TO authenticated;
