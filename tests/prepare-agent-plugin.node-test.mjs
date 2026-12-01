import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { prepareAgentPlugin, prepareClaudeAgentPlugin } from "../scripts/prepare-agent-plugin.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("plugin preparation includes exact canonical Skills and checks the contained installable package", async () => {
  const temporary = await mkdtemp(resolve(tmpdir(), "ohmyhost-plugin-package-"));
  try {
    const destination = resolve(temporary, "ohmyhost");
    await prepareAgentPlugin({ repository, destination });
    await prepareAgentPlugin({ repository, destination, check: true });
    const readme = await readFile(resolve(destination, "README.md"), "utf8");
    assert.match(readme, /current account membership, roles and.*token restrictions/iu);
    assert.doesNotMatch(
      readme,
      /project selection and preview\/publish rights are then approved|successful OAuth connection alone grants no application access|explicit grants/iu,
    );
    const path = "skills/ohmyhost-deploy/SKILL.md";
    assert.deepEqual(
      await readFile(resolve(destination, path)),
      await readFile(resolve(repository, "skills/ohmyhost-deploy/SKILL.md")),
    );
    for (const manifest of [".codex-plugin/plugin.json", ".claude-plugin/plugin.json"]) {
      const value = JSON.parse(await readFile(resolve(destination, manifest), "utf8"));
      assert.equal(value.skills, "./skills/");
      assert.equal(value.mcpServers, "./.mcp.json");
    }
    const claude = resolve(temporary, "ohmyhost-claude");
    await prepareClaudeAgentPlugin({ repository, destination: claude });
    await prepareClaudeAgentPlugin({ repository, destination: claude, check: true });
    assert.deepEqual((await readdir(resolve(claude, "skills"))).sort(), [
      "ohmyhost-build-portable-app",
      "ohmyhost-deploy",
      "ohmyhost-get-started",
      "ohmyhost-troubleshoot-deployment",
    ]);
    assert.equal((await readdir(resolve(destination, "skills"))).length, 10);
    const { version } = JSON.parse(
      await readFile(resolve(repository, "apps/product-cli/package.json"), "utf8"),
    );
    for (const plugin of [destination, claude]) {
      for (const skill of await readdir(resolve(plugin, "skills"))) {
        const markdown = await readFile(resolve(plugin, "skills", skill, "SKILL.md"), "utf8");
        assert.ok(markdown.includes(`Skill release ${version}.`));
        assert.ok(markdown.includes("https://ohmyho.st/client-release.json"));
      }
    }
    for (const file of [
      "skills/ohmyhost-build-portable-app/references/chat-stack.md",
      "skills/ohmyhost-build-portable-app/references/container-jobs.md",
      "skills/ohmyhost-build-portable-app/references/source-pointers.md",
      "skills/ohmyhost-deploy/references/database-setup.md",
      "skills/ohmyhost-deploy/references/preview.md",
      "skills/ohmyhost-get-started/references/customer-voice.md",
    ]) {
      assert.deepEqual(
        await readFile(resolve(claude, file)),
        await readFile(resolve(destination, file)),
      );
    }
    await writeFile(resolve(destination, path), "changed after preparation");
    await assert.rejects(
      prepareAgentPlugin({ repository, destination, check: true }),
      /bytes are stale/u,
    );
    await prepareAgentPlugin({ repository, destination });
    await writeFile(resolve(destination, ".env"), "PRIVATE_TEST_VALUE=true\n");
    await assert.rejects(prepareAgentPlugin({ repository, destination }), /unexpected files/u);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("plugin preparation refuses credential configuration and linked package resources", async () => {
  const temporary = await mkdtemp(resolve(tmpdir(), "ohmyhost-plugin-boundary-"));
  try {
    const local = resolve(temporary, "repository");
    const templates = resolve(local, "plugins/ohmyhost");
    await cp(resolve(repository, "plugins/ohmyhost"), templates, { recursive: true });
    await mkdir(resolve(local, "skills"));
    await cp(
      resolve(repository, "skills/ohmyhost-deploy"),
      resolve(local, "skills/ohmyhost-deploy"),
      { recursive: true },
    );
    const config = JSON.parse(await readFile(resolve(templates, ".mcp.json"), "utf8"));
    config.mcpServers.ohmyho.headers = { Authorization: "PRIVATE_TEST_VALUE" };
    await writeFile(resolve(templates, ".mcp.json"), JSON.stringify(config));
    await assert.rejects(prepareAgentPlugin({ repository: local }), /credential-free/u);
    await cp(resolve(repository, "plugins/ohmyhost/.mcp.json"), resolve(templates, ".mcp.json"));
    await symlink(
      resolve(repository, "skills/ohmyhost-deploy/SKILL.md"),
      resolve(local, "skills/ohmyhost-deploy/linked.md"),
    );
    await assert.rejects(prepareAgentPlugin({ repository: local }), /symbolic links/u);
    await rm(resolve(local, "skills/ohmyhost-deploy/linked.md"));
    await writeFile(
      resolve(local, "skills/ohmyhost-deploy/.env.local"),
      "PRIVATE_TEST_VALUE=true\n",
    );
    await assert.rejects(prepareAgentPlugin({ repository: local }), /credential files/u);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("every plugin manifest carries the public client release version", async () => {
  const { version } = JSON.parse(
    await readFile(resolve(repository, "apps/product-cli/package.json"), "utf8"),
  );
  for (const manifest of [
    "plugins/ohmyhost/.codex-plugin/plugin.json",
    "plugins/ohmyhost/.claude-plugin/plugin.json",
    "plugins/ohmyhost-claude/.claude-plugin/plugin.json",
  ]) {
    const plugin = JSON.parse(await readFile(resolve(repository, manifest), "utf8"));
    assert.equal(plugin.version, version, `${manifest} must ship client release ${version}`);
  }
});
