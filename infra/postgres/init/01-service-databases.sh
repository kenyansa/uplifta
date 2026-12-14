#!/usr/bin/env bash
# Runs once, when the Postgres volume is first initialised.
# Creates one database and one least-privilege login role per line of
# databases.txt, and stops every role connecting to any database but its own.
set -euo pipefail

list=/etc/uplifta/databases.txt

psql_admin() {
  psql -v ON_ERROR_STOP=1 --no-psqlrc --quiet --username "$POSTGRES_USER" "$@"
}

# Nobody but the superuser connects to the maintenance databases.
psql_admin --dbname postgres <<'SQL'
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
SQL

while IFS= read -r entry || [[ -n "$entry" ]]; do
  [[ -z "$entry" || "$entry" == \#* ]] && continue
  name="${entry//-/_}"
  var="PG_PASSWORD_${name^^}"
  password="${!var:-}"
  if [[ -z "$password" ]]; then
    echo "init: $var is not set; run 'npm run infra:up' to generate it" >&2
    exit 1
  fi

  psql_admin --dbname postgres -v name="$name" -v password="$password" <<'SQL'
CREATE ROLE :"name" LOGIN PASSWORD :'password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE DATABASE :"name" OWNER :"name";
REVOKE ALL ON DATABASE :"name" FROM PUBLIC;
SQL

  # Inside the new database: only its owner may use the public schema.
  psql_admin --dbname "$name" -v name="$name" <<'SQL'
ALTER SCHEMA public OWNER TO :"name";
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SQL

  echo "init: created database and role $name"
done < "$list"
