import { createHash } from "node:crypto";
import { Client } from "pg";
import { afterEach, expect, it } from "vitest";
import {
  executeExpandOnlyMigrations,
  projectSqlRoleName,
  type DatabaseMigrationClient,
} from "@ohmyhost/platform";
import { startTestPostgres, type TestPostgres } from "../../control-api/test/postgres.js";

const databases: TestPostgres[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.end();
  for (const database of databases.splice(0)) await database.stop();
});
function migration(sequence: number, sql: string) {
  const body = new TextEncoder().encode(sql);
  return {
    path: `20261008${String(sequence).padStart(6, "0")}_rls.sql`,
    body,
    size: body.byteLength,
    digest: `sha256:${createHash("sha256").update(body).digest("hex")}` as const,
  };
}
async function fixture() {
  const database = await startTestPostgres();
  databases.push(database);
  const owner = projectSqlRoleName("00000000000000000000000003", "migration");
  const runtime = projectSqlRoleName("00000000000000000000000003", "runtime");
  await database.pool.query(
    `CREATE ROLE ${owner} LOGIN NOBYPASSRLS; CREATE ROLE ${runtime} LOGIN NOBYPASSRLS; DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO %I', current_database(), '${owner}'); END $$; GRANT USAGE, CREATE ON SCHEMA public TO ${owner}`,
  );
  async function connect(role: string) {
    const url = new URL(String(database.pool.options.connectionString));
    url.username = role;
    const client = new Client({
      connectionString: url.toString(),
      options: "-c search_path=public",
    });
    await client.connect();
    clients.push(client);
    return client;
  }
  const migrator = await connect(owner);
  const application = await connect(runtime);
  return {
    database,
    migrator,
    application,
    runtime,
    port: migrator as unknown as DatabaseMigrationClient,
  };
}
it("installs the explicit extensions as the restricted project migrator and preserves the trigram index on replay", async () => {
  const { application, migrator, runtime, port } = await fixture();
  const search = migration(
    1,
    `CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS ltree WITH SCHEMA extensions;
CREATE TABLE public.products(id integer PRIMARY KEY, name text NOT NULL, label extensions.citext, path extensions.ltree);
CREATE INDEX products_name_trgm ON public.products USING gin (name extensions.gin_trgm_ops);`,
  );

  await expect(executeExpandOnlyMigrations(port, [search])).resolves.toMatchObject({
    appliedPaths: [search.path],
  });
  await migrator.query(`INSERT INTO public.products VALUES (1, 'Schmidt', 'Product', 'store.product'), (2, 'Kramer', 'Other', 'store.other');
GRANT USAGE ON SCHEMA extensions TO ${runtime};
GRANT SELECT ON public.products TO ${runtime}`);
  await application.query("SET enable_seqscan TO off");
  const query =
    "SELECT id FROM public.products WHERE name OPERATOR(extensions.%) 'Schmit' ORDER BY id";
  expect((await application.query(query)).rows).toEqual([{ id: 1 }]);
  expect(
    (
      await application.query(
        "SELECT id FROM public.products WHERE label OPERATOR(extensions.=) 'PRODUCT'::extensions.citext AND path OPERATOR(extensions.<@) 'store'::extensions.ltree",
      )
    ).rows,
  ).toEqual([{ id: 1 }]);
  const plan = await application.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query}`);
  expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
    "Bitmap Index Scan on products_name_trgm",
  );
  await expect(executeExpandOnlyMigrations(port, [search])).resolves.toMatchObject({
    appliedPaths: [],
  });
  expect((await application.query(query)).rows).toEqual([{ id: 1 }]);
});

const foundation = `CREATE TABLE public.documents(id integer PRIMARY KEY, owner_id text NOT NULL, note text);
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_policy ON public.documents FOR ALL TO PUBLIC
USING (owner_id = current_setting('test.actor', true)) WITH CHECK (owner_id = current_setting('test.actor', true));
CREATE POLICY visible_policy ON public.documents AS RESTRICTIVE FOR SELECT USING (note <> 'hidden');`;

it("enforces two actors, atomically changes policies, replays immutable files and permits default deny", async () => {
  const { database, application, migrator, runtime, port } = await fixture();
  const first = migration(1, foundation);
  await expect(executeExpandOnlyMigrations(port, [first])).resolves.toMatchObject({
    appliedPaths: [first.path],
  });
  await database.pool.query(
    `INSERT INTO public.documents VALUES (1,'alice','visible'),(2,'bob','visible'),(3,'alice','hidden'); GRANT USAGE ON SCHEMA public TO ${runtime}; GRANT SELECT,INSERT,UPDATE,DELETE ON public.documents TO ${runtime}`,
  );
  expect((await migrator.query("SELECT id FROM public.documents")).rows).toEqual([]);
  for (const [actor, id] of [
    ["alice", 1],
    ["bob", 2],
  ] as const) {
    await application.query("BEGIN");
    await application.query("SELECT set_config('test.actor',$1,true)", [actor]);
    expect((await application.query("SELECT id FROM public.documents ORDER BY id")).rows).toEqual([
      { id },
    ]);
    expect(
      (await application.query("UPDATE public.documents SET note='updated' RETURNING id")).rows,
    ).toEqual([{ id }]);
    await expect(
      application.query("INSERT INTO public.documents VALUES(9,'someone_else','bad')"),
    ).rejects.toMatchObject({ code: "42501" });
    await application.query("ROLLBACK");
  }
  const invalidReplacement = migration(
    2,
    "DROP POLICY visible_policy ON public.documents; CREATE POLICY visible_policy ON public.documents USING (missing_column = 1);",
  );
  await expect(
    executeExpandOnlyMigrations(port, [first, invalidReplacement]),
  ).rejects.toMatchObject({ reason: "execution_failed", path: invalidReplacement.path });
  expect(
    (
      await database.pool.query(
        "SELECT polname FROM pg_policy WHERE polname='visible_policy' AND polrelid='public.documents'::regclass",
      )
    ).rows,
  ).toEqual([{ polname: "visible_policy" }]);
  const replacement = migration(
    2,
    `ALTER POLICY owner_policy ON public.documents USING (owner_id = current_setting('test.actor', true)) WITH CHECK (owner_id = current_setting('test.actor', true));
DROP POLICY visible_policy ON public.documents RESTRICT;
CREATE POLICY visible_policy ON public.documents AS RESTRICTIVE FOR SELECT USING (true);`,
  );
  await executeExpandOnlyMigrations(port, [first, replacement]);
  await application.query("SELECT set_config('test.actor','alice',false)");
  expect((await application.query("SELECT id FROM public.documents ORDER BY id")).rows).toEqual([
    { id: 1 },
    { id: 3 },
  ]);
  await expect(executeExpandOnlyMigrations(port, [first, replacement])).resolves.toMatchObject({
    appliedPaths: [],
    replayedPaths: [first.path, replacement.path],
  });
  await expect(
    executeExpandOnlyMigrations(port, [migration(1, foundation + "\n-- changed"), replacement]),
  ).rejects.toMatchObject({ reason: "ledger_conflict", path: first.path });
  const deny = migration(
    3,
    "DROP POLICY IF EXISTS owner_policy ON public.documents; DROP POLICY visible_policy ON public.documents;",
  );
  await executeExpandOnlyMigrations(port, [first, replacement, deny]);
  expect((await application.query("SELECT id FROM public.documents")).rows).toEqual([]);
  expect(
    (
      await database.pool.query(
        "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='public.documents'::regclass",
      )
    ).rows,
  ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
});

it("rolls back incomplete protection, invalid expressions and non-owned or nonordinary targets", async () => {
  const { database, port } = await fixture();
  const first = migration(
    1,
    "CREATE TABLE public.documents(id integer, owner_id text); CREATE VIEW public.document_view AS SELECT id FROM public.documents; CREATE TABLE public.partitioned(id integer) PARTITION BY RANGE(id);",
  );
  await executeExpandOnlyMigrations(port, [first]);
  await database.pool.query("CREATE TABLE public.foreign_table(id integer)");
  for (const sql of [
    "ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;",
    "CREATE POLICY p ON public.documents USING (true);",
    "ALTER TABLE public.document_view ENABLE ROW LEVEL SECURITY;",
    "ALTER TABLE public.partitioned ENABLE ROW LEVEL SECURITY;",
    "ALTER TABLE public.foreign_table ENABLE ROW LEVEL SECURITY;",
    "ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY; ALTER TABLE public.documents FORCE ROW LEVEL SECURITY; CREATE POLICY p ON public.documents USING (missing_column = 1);",
  ]) {
    const candidate = migration(2, sql);
    await expect(executeExpandOnlyMigrations(port, [first, candidate])).rejects.toMatchObject({
      path: candidate.path,
    });
    expect(
      (
        await database.pool.query(
          "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='public.documents'::regclass",
        )
      ).rows,
    ).toEqual([{ relrowsecurity: false, relforcerowsecurity: false }]);
    expect(
      (await database.pool.query("SELECT path FROM ohmyhost.schema_migrations ORDER BY path")).rows,
    ).toEqual([{ path: first.path }]);
    expect(
      (
        await database.pool.query(
          "SELECT polname FROM pg_policy WHERE polrelid='public.documents'::regclass",
        )
      ).rows,
    ).toEqual([]);
  }
  const continuedEscape = migration(
    2,
    String.raw`CREATE TABLE public.escape_probe(note text DEFAULT E''
'\')'); COMMIT; -- '
;
CREATE TABLE public.failure AS SELECT 1/0;`,
  );
  const escapedResult = await executeExpandOnlyMigrations(port, [first, continuedEscape]).catch(
    (error: unknown) => error,
  );
  expect(
    (await database.pool.query("SELECT to_regclass('public.escape_probe') AS relation")).rows,
  ).toEqual([{ relation: null }]);
  expect(escapedResult).toMatchObject({ reason: "not_admitted", path: continuedEscape.path });
  const changedStringMode = migration(
    2,
    "CREATE TABLE public.string_mode AS SELECT set_config('standard_conforming_strings','off',true) AS mode;",
  );
  const ordinaryEscape = migration(
    3,
    String.raw`CREATE TABLE public.escape_probe(note text DEFAULT '\')'); COMMIT; -- '
;
CREATE TABLE public.failure AS SELECT 1/0;`,
  );
  const modeResult = await executeExpandOnlyMigrations(port, [
    first,
    changedStringMode,
    ordinaryEscape,
  ]).catch((error: unknown) => error);
  expect(
    (
      await database.pool.query(
        "SELECT to_regclass('public.escape_probe') AS relation,to_regclass('public.string_mode') AS settings",
      )
    ).rows,
  ).toEqual([{ relation: null, settings: null }]);
  expect(modeResult).toMatchObject({ reason: "execution_failed", path: ordinaryEscape.path });
});

it("rejects incidental policy or flag mutation outside the exact declared policy target", async () => {
  const { database, port, runtime, migrator } = await fixture();
  const first = migration(1, foundation);
  await executeExpandOnlyMigrations(port, [first]);
  for (const indirect of [
    "ALTER POLICY visible_policy ON public.documents USING (true)",
    "ALTER TABLE public.documents DISABLE ROW LEVEL SECURITY",
    `ALTER POLICY owner_policy ON public.documents TO ${runtime}`,
    "DELETE FROM ohmyhost.schema_migrations",
    "ALTER POLICY owner_policy ON public.documents USING (true)",
    "DROP POLICY owner_policy ON public.documents",
  ]) {
    // A pre-existing function can have effects that the SQL admission reader cannot infer.
    await migrator.query(
      `CREATE OR REPLACE FUNCTION public.mutate_policy() RETURNS integer LANGUAGE plpgsql AS $body$ BEGIN EXECUTE '${indirect}'; RETURN 1; END $body$;`,
    );
    const candidate = migration(
      2,
      `ALTER POLICY owner_policy ON public.documents USING (owner_id = current_setting('test.actor',true));
CREATE TABLE public.side_effect AS SELECT public.mutate_policy() AS value;`,
    );
    await expect(executeExpandOnlyMigrations(port, [first, candidate])).rejects.toMatchObject({
      reason: indirect.startsWith("DELETE") ? "ledger_conflict" : "catalog_changed",
      path: candidate.path,
    });
    expect(
      (
        await database.pool.query(
          "SELECT pg_get_expr(polqual,polrelid) AS expression FROM pg_policy WHERE polname='visible_policy' AND polrelid='public.documents'::regclass",
        )
      ).rows[0]?.expression,
    ).toBe("(note <> 'hidden'::text)");
    expect(
      (
        await database.pool.query(
          "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='public.documents'::regclass",
        )
      ).rows,
    ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    expect(
      (await database.pool.query("SELECT to_regclass('public.side_effect') AS relation")).rows,
    ).toEqual([{ relation: null }]);
    if (
      indirect === "ALTER POLICY owner_policy ON public.documents USING (true)" ||
      indirect.startsWith("DROP POLICY")
    ) {
      const declared = migration(
        2,
        "ALTER POLICY owner_policy ON public.documents USING (owner_id = current_setting('test.actor',true));",
      );
      const later = migration(
        3,
        "CREATE TABLE public.side_effect AS SELECT public.mutate_policy() AS value;",
      );
      await expect(
        executeExpandOnlyMigrations(port, [first, declared, later]),
      ).rejects.toMatchObject({ reason: "catalog_changed", path: later.path });
      expect(
        (await database.pool.query("SELECT path FROM ohmyhost.schema_migrations ORDER BY path"))
          .rows,
      ).toEqual([{ path: first.path }]);
    }
  }
});

const advisorFunctions = (verb: string, predicate: string) => `
${verb} FUNCTION public.assert_case_advisor_assignment() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.memberships WHERE id = NEW.advisor_id AND ${predicate}) THEN
    RAISE EXCEPTION 'Advisor required';
  END IF;
  RETURN NEW;
END;
$body$;
${verb} FUNCTION public.prevent_membership_assignment_invalidation() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF EXISTS (SELECT 1 FROM public.cases WHERE advisor_id = NEW.id) AND NOT (${predicate.replace("role", "NEW.role")}) THEN
    RAISE EXCEPTION 'Advisor still assigned';
  END IF;
  RETURN NEW;
END;
$body$;`;

it("replaces both assignment functions in one migration with data and existing triggers", async () => {
  const { migrator, port } = await fixture();
  const baseline = migration(
    1,
    `
CREATE TABLE public.memberships(id integer PRIMARY KEY, role text NOT NULL);
CREATE TABLE public.cases(id integer PRIMARY KEY, advisor_id integer NOT NULL);
${advisorFunctions("CREATE", "role = 'ADVISOR'")}
CREATE TRIGGER assert_assignment BEFORE INSERT ON public.cases FOR EACH ROW
  EXECUTE FUNCTION public.assert_case_advisor_assignment();
CREATE TRIGGER prevent_invalidation BEFORE UPDATE ON public.memberships FOR EACH ROW
  EXECUTE FUNCTION public.prevent_membership_assignment_invalidation();`,
  );
  const replacement = migration(
    2,
    advisorFunctions("CREATE OR REPLACE", "role IN ('ADMIN', 'ADVISOR')"),
  );
  await executeExpandOnlyMigrations(port, [baseline]);
  await migrator.query(
    "INSERT INTO public.memberships VALUES (1, 'ADVISOR'), (2, 'ADMIN'); INSERT INTO public.cases VALUES (1, 1)",
  );
  await expect(migrator.query("INSERT INTO public.cases VALUES (2, 2)")).rejects.toMatchObject({
    code: "P0001",
  });
  await expect(
    migrator.query("UPDATE public.memberships SET role = 'ADMIN' WHERE id = 1"),
  ).rejects.toMatchObject({ code: "P0001" });

  const fromCatalog =
    "SELECT oid::text FROM pg_trigger WHERE tgrelid IN ('public.cases'::regclass, 'public.memberships'::regclass) ORDER BY oid";
  const triggers = (await migrator.query(fromCatalog)).rows;
  await expect(executeExpandOnlyMigrations(port, [baseline, replacement])).resolves.toMatchObject({
    appliedPaths: [replacement.path],
    replayedPaths: [baseline.path],
  });
  await expect(executeExpandOnlyMigrations(port, [baseline, replacement])).resolves.toMatchObject({
    appliedPaths: [],
    replayedPaths: [baseline.path, replacement.path],
  });
  expect((await migrator.query(fromCatalog)).rows).toEqual(triggers);
  await migrator.query(
    "INSERT INTO public.cases VALUES (2, 2); UPDATE public.memberships SET role = 'ADMIN' WHERE id = 1",
  );
  await expect(
    migrator.query("UPDATE public.memberships SET role = 'MEMBER' WHERE id = 1"),
  ).rejects.toMatchObject({ code: "P0001" });
  expect((await migrator.query("SELECT * FROM public.cases ORDER BY id")).rows).toEqual([
    { id: 1, advisor_id: 1 },
    { id: 2, advisor_id: 2 },
  ]);
});

it("rolls back function replacements that change identity or privileges, target a foreign owner, or drop a function", async () => {
  const { database, migrator, port } = await fixture();
  const baseline = migration(
    1,
    `
CREATE FUNCTION public.owned() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;
CREATE FUNCTION public.owned(text) RETURNS integer LANGUAGE sql AS $$ SELECT 11 $$;
CREATE FUNCTION public.precision_owned(float(24), interval day to second) RETURNS integer LANGUAGE sql AS $$ SELECT 12 $$;
CREATE FUNCTION public.definer() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$ SELECT 22 $$;
CREATE TABLE public.indexed(value integer);
CREATE FUNCTION public.derived(value integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT value + 1 $$;
CREATE INDEX on public.indexed(public.derived(value));
CREATE FUNCTION public.amount_allowed(value integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT value >= 0 $$;
CREATE FUNCTION public.valid_amount(value integer) RETURNS boolean LANGUAGE sql IMMUTABLE RETURN public.amount_allowed(value);
CREATE TABLE public.payments(amount integer CHECK (public.valid_amount(amount)));
CREATE FUNCTION foreign_app.owned() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;
CREATE FUNCTION public.adjust() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;`,
  );
  await database.pool.query(
    `CREATE SCHEMA foreign_app AUTHORIZATION ${projectSqlRoleName("00000000000000000000000003", "migration")}`,
  );
  await executeExpandOnlyMigrations(port, [baseline]);
  await database.pool.query(
    "CREATE FUNCTION public.foreign_owned() RETURNS integer LANGUAGE sql AS $$ SELECT 3 $$",
  );
  await migrator.query(`
    INSERT INTO public.payments VALUES (0);
    CREATE FUNCTION public.owned(integer) RETURNS integer LANGUAGE sql AS $$ SELECT 3 $$;
    CREATE FUNCTION public.precision_owned(double precision, interval) RETURNS integer LANGUAGE sql AS $$ SELECT 13 $$;
    CREATE TRIGGER external_trigger BEFORE INSERT ON public.payments FOR EACH ROW EXECUTE FUNCTION public.adjust();
  `);
  const changesCheck = migration(
    2,
    "CREATE OR REPLACE FUNCTION public.amount_allowed(value integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT value > 0 $$",
  );
  await expect(executeExpandOnlyMigrations(port, [baseline, changesCheck])).rejects.toMatchObject({
    reason: "not_admitted",
    path: changesCheck.path,
  });
  expect(
    (await migrator.query("SELECT public.valid_amount(amount) AS valid FROM public.payments")).rows,
  ).toEqual([{ valid: true }]);
  const changeOwned =
    "CREATE OR REPLACE FUNCTION public.owned() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$;";
  for (const [sql, reason] of [
    [
      "CREATE OR REPLACE FUNCTION public.owned(bigint) RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE FUNCTION public.owned(text) RETURNS bigint LANGUAGE sql AS $$ SELECT 2 $$",
      "execution_failed",
    ],
    [
      "CREATE OR REPLACE FUNCTION public.owned() RETURNS integer LANGUAGE plpgsql AS $$ BEGIN RETURN 2; END; $$",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE FUNCTION public.owned() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$ SELECT 2 $$",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE FUNCTION public.definer() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE FUNCTION public.foreign_owned() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE FUNCTION public.derived(value integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT value + 2 $$",
      "not_admitted",
    ],
    [
      "CREATE FUNCTION public.same_file() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$; CREATE OR REPLACE FUNCTION public.same_file() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE TRIGGER external_trigger BEFORE INSERT ON public.payments FOR EACH ROW EXECUTE FUNCTION public.adjust()",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE FUNCTION public.owned(integer) RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE FUNCTION foreign_app.owned() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$",
      "not_admitted",
    ],
    [
      "CREATE OR REPLACE FUNCTION public.precision_owned(double precision, interval) RETURNS integer LANGUAGE sql AS $$ SELECT 4 $$",
      "not_admitted",
    ],
    ["DROP FUNCTION public.owned()", "not_admitted"],
  ] as const) {
    const candidate = migration(2, `${changeOwned}\n${sql};`);
    await expect(executeExpandOnlyMigrations(port, [baseline, candidate])).rejects.toMatchObject({
      reason,
      path: candidate.path,
    });
    expect((await migrator.query("SELECT public.owned() AS retained")).rows).toEqual([
      { retained: 1 },
    ]);
    expect((await migrator.query("SELECT path FROM ohmyhost.schema_migrations")).rows).toEqual([
      { path: baseline.path },
    ]);
  }
  const exact = migration(
    2,
    `${changeOwned}
    ${changeOwned}
    CREATE OR REPLACE FUNCTION public.precision_owned(real, interval) RETURNS integer LANGUAGE sql AS $$ SELECT 14 $$;
  `,
  );
  await expect(executeExpandOnlyMigrations(port, [baseline, exact])).resolves.toMatchObject({
    appliedPaths: [exact.path],
  });
  expect((await migrator.query("SELECT public.owned('record') AS overload")).rows).toEqual([
    { overload: 11 },
  ]);
  expect(
    (await migrator.query("SELECT public.precision_owned(1::real, '0'::interval) AS value")).rows,
  ).toEqual([{ value: 14 }]);
  const createFresh = migration(
    3,
    `
    CREATE FUNCTION fresh(value int, scale numeric(8,2) DEFAULT 2) RETURNS numeric LANGUAGE sql AS $$ SELECT value * scale $$;
    CREATE TABLE public.fresh_payments(amount integer);
    CREATE TRIGGER fresh_trigger BEFORE INSERT ON public.fresh_payments FOR EACH ROW EXECUTE FUNCTION public.adjust();
  `,
  );
  const replaceFresh = migration(
    4,
    `
    CREATE OR REPLACE FUNCTION public.fresh(value integer, scale numeric DEFAULT 2) RETURNS numeric LANGUAGE sql AS $$ SELECT value * scale + 1 $$;
    CREATE OR REPLACE TRIGGER fresh_trigger AFTER INSERT ON public.fresh_payments FOR EACH ROW EXECUTE FUNCTION public.adjust();
  `,
  );
  await expect(
    executeExpandOnlyMigrations(port, [baseline, exact, createFresh, replaceFresh]),
  ).resolves.toMatchObject({
    appliedPaths: [createFresh.path, replaceFresh.path],
  });
  expect((await migrator.query("SELECT public.fresh(3) AS value")).rows).toEqual([{ value: "7" }]);
});

it("replaces existing user triggers in place or as an adjacent restricted pair", async () => {
  const { database, migrator, port } = await fixture();
  const baseline = migration(
    1,
    `
CREATE TABLE public.values_log(value integer);
CREATE FUNCTION public.increment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.value := NEW.value+1; RETURN NEW; END $$;
CREATE FUNCTION public.double_value() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.value := NEW.value*2; RETURN NEW; END $$;
CREATE TRIGGER Ädjust BEFORE INSERT ON public.values_log FOR EACH ROW EXECUTE FUNCTION public.increment();`,
  );
  await executeExpandOnlyMigrations(port, [baseline]);
  await migrator.query("INSERT INTO public.values_log VALUES (1)");
  await database.pool.query(
    "CREATE TABLE public.foreign_log(value integer); CREATE TRIGGER Ädjust BEFORE INSERT ON public.foreign_log FOR EACH ROW EXECUTE FUNCTION public.increment()",
  );
  for (const sql of [
    "CREATE OR REPLACE TRIGGER missing BEFORE INSERT ON public.values_log FOR EACH ROW EXECUTE FUNCTION public.increment()",
    "CREATE OR REPLACE TRIGGER Ädjust BEFORE INSERT ON public.foreign_log FOR EACH ROW EXECUTE FUNCTION public.increment()",
    "DROP TRIGGER IF EXISTS Ädjust ON public.values_log",
    "DROP TRIGGER IF EXISTS Ädjust ON public.values_log CASCADE; CREATE TRIGGER Ädjust BEFORE INSERT ON public.values_log FOR EACH ROW EXECUTE FUNCTION public.increment()",
    "DROP TRIGGER IF EXISTS Ädjust ON public.values_log; CREATE TRIGGER different BEFORE INSERT ON public.values_log FOR EACH ROW EXECUTE FUNCTION public.increment()",
  ]) {
    const candidate = migration(2, sql);
    await expect(executeExpandOnlyMigrations(port, [baseline, candidate])).rejects.toMatchObject({
      reason: "not_admitted",
      path: candidate.path,
    });
  }
  const replace = migration(
    2,
    "CREATE OR REPLACE TRIGGER Ädjust BEFORE INSERT ON public.values_log FOR EACH ROW EXECUTE FUNCTION public.double_value();",
  );
  const pair = migration(
    3,
    "DROP TRIGGER IF EXISTS Ädjust ON public.values_log; CREATE TRIGGER Ädjust BEFORE INSERT ON public.values_log FOR EACH ROW EXECUTE FUNCTION public.increment();",
  );
  await executeExpandOnlyMigrations(port, [baseline, replace]);
  await migrator.query("INSERT INTO public.values_log VALUES (5)");
  await executeExpandOnlyMigrations(port, [baseline, replace, pair]);
  await migrator.query("INSERT INTO public.values_log VALUES (20)");
  expect((await migrator.query("SELECT value FROM public.values_log ORDER BY value")).rows).toEqual(
    [{ value: 2 }, { value: 10 }, { value: 21 }],
  );
});
