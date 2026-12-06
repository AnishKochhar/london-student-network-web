SELECT name AS table_name, to_regclass('public.' || name) IS NOT NULL AS ok
FROM unnest(ARRAY['events', 'event_payments']) AS name;
