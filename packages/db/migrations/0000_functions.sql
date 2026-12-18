-- Functions the schema relies on. Hand-written (drizzle-kit generate --custom); forward-only.

-- UUIDv7 (RFC 9562): 48-bit Unix epoch milliseconds, then random bits, so ids sort by
-- creation time and index well. PostgreSQL 18 adds a native uuidv7(); Aurora runs 17.
-- Starts from a random v4 UUID, overlays the timestamp on bytes 0-5 and turns the version
-- nibble 0100 into 0111 by setting bits 52 and 53; the variant bits stay 10.
CREATE FUNCTION uuid_generate_v7() RETURNS uuid
LANGUAGE sql VOLATILE PARALLEL SAFE
AS $$
  SELECT encode(
    set_bit(
      set_bit(
        overlay(
          uuid_send(gen_random_uuid())
          PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
          FROM 1 FOR 6
        ),
        52, 1
      ),
      53, 1
    ),
    'hex'
  )::uuid
$$;
