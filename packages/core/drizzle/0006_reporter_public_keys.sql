-- Drop private and incidental members without changing reporter identity or reputation.
UPDATE conditions.reporter
SET pub_jwk = jsonb_strip_nulls(jsonb_build_object(
  'kty', pub_jwk->'kty', 'crv', pub_jwk->'crv', 'x', pub_jwk->'x', 'y', pub_jwk->'y'
))
WHERE CASE WHEN jsonb_typeof(pub_jwk) = 'object'
  THEN pub_jwk - ARRAY['kty','crv','x','y'] <> '{}'::jsonb
  ELSE true END;
