SELECT
    'TABLE' AS privilege_scope,
    table_name,
    NULL AS column_name,
    grantee,
    privilege_type
FROM information_schema.table_privileges
WHERE table_schema = 'public'
  AND table_name IN ('profiles', 'contracts', 'proposals')
  AND grantee IN ('anon', 'authenticated')

UNION ALL

SELECT
    'COLUMN' AS privilege_scope,
    table_name,
    column_name,
    grantee,
    privilege_type
FROM information_schema.column_privileges
WHERE table_schema = 'public'
  AND table_name IN ('profiles', 'contracts', 'proposals')
  AND grantee IN ('anon', 'authenticated')
  AND privilege_type = 'SELECT'

ORDER BY table_name, grantee, privilege_scope, column_name;