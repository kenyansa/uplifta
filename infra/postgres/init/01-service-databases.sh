#!/usr/bin/env bash
# Creates one database and one least-privilege login role per line of
# databases.txt, and stops every role connecting to any database but its own.
#
# Postgres runs this when its volume is first initialised, and `infra:up` runs
# it again on every start, so each statement must be safe to repeat.
set -euo pipefail

list=/etc/uplifta/databases.txt

psql_admin() {
  psql -v ON_ERROR_STOP=1 --no-psqlrc --quiet --username "$POSTGRES_USER" "$@"
}

# Creates a login role, unless it exists; an existing password is not changed.
create_role() {
  local role="$1"
  local var="PG_PASSWORD_${role^^}"
  local password="${!var:-}"
  if [[ -z "$password" ]]; then
    echo "init: $var is not set; run 'npm run infra:up' to generate it" >&2
    exit 1
  fi
  psql_admin --dbname postgres -v role="$role" -v password="$password" <<'SQL'
SELECT format(
  'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  :'role', :'password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role') \gexec
SQL
}

# Nobody but the superuser connects to the maintenance databases.
psql_admin --dbname postgres <<'SQL'
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
SQL

while read -r entry flag || [[ -n "$entry" ]]; do
  [[ -z "$entry" || "$entry" == \#* ]] && continue
  name="${entry//-/_}"
  owner="$name"
  case "$flag" in
    "") ;;
    +owner) owner="${name}_owner" ;;
    *)
      echo "init: cannot read \"$entry $flag\" in databases.txt" >&2
      exit 1
      ;;
  esac

  create_role "$name"
  [[ "$owner" == "$name" ]] || create_role "$owner"

  psql_admin --dbname postgres -v name="$name" -v owner="$owner" <<'SQL'
SELECT format('CREATE DATABASE %I OWNER %I', :'name', :'owner')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'name') \gexec
REVOKE ALL ON DATABASE :"name" FROM PUBLIC;
SQL

  # Inside the database: only its owner may use the public schema.
  psql_admin --dbname "$name" -v owner="$owner" <<'SQL'
ALTER SCHEMA public OWNER TO :"owner";
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SQL

  # With a separate owner, the service's role may connect and look inside the
  # schema. What it may do with each table is granted by the migrations.
  # REASSIGN moves a database that predates the flag, and everything in it.
  if [[ "$owner" != "$name" ]]; then
    psql_admin --dbname "$name" -v name="$name" -v owner="$owner" <<'SQL'
REASSIGN OWNED BY :"name" TO :"owner";
REVOKE ALL ON DATABASE :"name" FROM :"name";
GRANT CONNECT ON DATABASE :"name" TO :"name";
REVOKE ALL ON SCHEMA public FROM :"name";
GRANT USAGE ON SCHEMA public TO :"name";
SQL
  fi

  echo "init: database $name is ready, owned by $owner"
done < "$list"
