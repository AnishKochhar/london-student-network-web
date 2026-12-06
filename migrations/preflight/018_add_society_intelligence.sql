SELECT name AS table_name, to_regclass('public.' || name) IS NULL AS ok
FROM unnest(ARRAY[
    'universities',
    'societies',
    'society_sources',
    'society_import_candidates',
    'society_contacts',
    'society_event_candidates',
    'society_review_items',
    'society_claim_invites',
    'society_interactions',
    'saved_societies'
]) AS name
ORDER BY name;
