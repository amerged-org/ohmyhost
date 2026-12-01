import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { extractProfileName, InvalidCommandError } from "../src/command.js";
import { parseWithLinkedProject } from "../src/composition.js";

// Every `ohmyhost ...` command that a Skill, an error action or an error text prints must be one
// the parser accepts. The test runs nothing and evaluates no shell: it extracts the commands and
// hands them to the same parser the entry point uses.

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ULID = "01K3AAAAAAAAAAAAAAAAAAAAAA";
const EMPTY_ALLOWED = new Set(["SIGNUP_SOURCE"]);
/** The binding probe of the first deployment: valid with a linked project, refused without one. */
const BINDING_PROBE = "project status";
const PROBE_SOURCES = new Set(["skills/ohmyhost-deploy/SKILL.md", "apps/product-cli/src/cli.ts"]);

interface Printed {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly fenced: boolean;
}

const markdownFiles = async (directory: string): Promise<string[]> => {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await markdownFiles(path)));
    // The generated surface reference has its own comparison test.
    else if (entry.name.endsWith(".md") && entry.name !== "surfaces.md") found.push(path);
  }
  return found;
};

const fromMarkdown = (file: string, source: string): Printed[] => {
  const printed: Printed[] = [];
  const lines = source.split("\n");
  let fenced = false;
  let paragraph: { readonly text: string; readonly line: number }[] = [];
  // A backticked span may wrap across the lines of one paragraph, so spans are read per paragraph.
  const flush = (): void => {
    if (paragraph.length === 0) return;
    const text = paragraph.map((entry) => entry.text).join("\n");
    for (const span of text.matchAll(/`([^`]+)`/gu)) {
      const before = text.slice(0, span.index).split("\n").length - 1;
      printed.push({
        file,
        line: (paragraph[0]?.line ?? 1) + before,
        text: (span[1] ?? "").replaceAll(/\s*\n\s*/gu, " "),
        fenced: false,
      });
    }
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index] ?? "";
    if (/^\s*```/u.test(line)) {
      flush();
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      const first = index + 1;
      while (line.endsWith("\\") && index + 1 < lines.length) {
        index += 1;
        line = `${line.slice(0, -1)} ${lines[index] ?? ""}`;
      }
      printed.push({ file, line: first, text: line, fenced: true });
    } else if (line.trim() === "") {
      flush();
    } else {
      paragraph.push({ text: line, line: index + 1 });
    }
  }
  flush();
  return printed;
};

const fromTypeScript = (file: string, source: string, only?: readonly string[]): Printed[] => {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const printed: Printed[] = [];
  const add = (node: ts.Node, text: string): void => {
    const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
    printed.push({ file, line: line + 1, text, fenced: false });
  };
  const visit = (node: ts.Node, inside: boolean): void => {
    const here =
      inside ||
      only === undefined ||
      (ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        only.includes(node.name.text));
    if (here && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)))
      add(node, node.text);
    else if (here && ts.isTemplateExpression(node))
      add(
        node,
        node.head.text +
          node.templateSpans
            .map(
              (span) =>
                // The command-prefix expressions stand for the program's name; any other expression
                // is marked, and a marker takes the value of the flag before it or nothing.
                (/(?:[Cc]ommandPrefix|prefix)$/u.test(span.expression.getText(tree))
                  ? "ohmyhost"
                  : EXPRESSION) + span.literal.text,
            )
            .join(""),
      );
    ts.forEachChild(node, (child) => visit(child, here));
  };
  visit(tree, false);
  return printed;
};

/** Stands for a template expression whose value is not known. */
const EXPRESSION = "\u0001";

interface Command {
  readonly tokens: readonly string[];
  readonly endedByJson: boolean;
  /** Usage notation (`[--flag]`, `a|b`) rather than a command that could be run. */
  readonly notation: boolean;
}

/** The commands a printed text names: from the word `ohmyhost` to `--json` or a shell operator. */
const commandsIn = (text: string): Command[] => {
  const starts = [...text.matchAll(/(?<![\w./@:$-])ohmyhost(?=[ \t]+[a-z])/gu)].map(
    (match) => match.index ?? 0,
  );
  return starts.map((start, position) => {
    const container = ["'", '"', "`"].includes(text[start - 1] ?? "") ? text[start - 1] : undefined;
    const limit = starts[position + 1] ?? text.length;
    return tokenize(text.slice(start, limit), container);
  });
};

const tokenize = (segment: string, container: string | undefined): Command => {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: string | undefined;
  let notation = false;
  let endedByJson = false;
  const push = (): void => {
    if (!started) return;
    tokens.push(current);
    current = "";
    started = false;
  };
  const characters = [...segment];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index] as string;
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else current += character;
      continue;
    }
    if (container !== undefined && character === container) break;
    if (character === "\n") break;
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
    } else if (/\s/u.test(character)) {
      push();
    } else if (character === "<") {
      // A placeholder in angle brackets is not a redirection.
      const placeholder = /^<[A-Za-z_][A-Za-z0-9_ -]*>/u.exec(characters.slice(index).join(""));
      if (placeholder === null) break;
      current += placeholder[0];
      started = true;
      index += placeholder[0].length - 1;
    } else if (character === "|" && current !== "" && /\S/u.test(characters[index + 1] ?? " ")) {
      current += character;
      notation = true;
    } else if (character === "|" || character === "&" || character === ";" || character === ">") {
      break;
    } else {
      // Usage notation is an unquoted bracket; a bracket inside quotes is a literal value.
      if (character === "[") notation = true;
      current += character;
      started = true;
    }
  }
  push();
  // `--json.` ends a sentence, not an option.
  const json = tokens.findIndex((token) => /^--json[.,;:)]*$/u.test(token));
  if (json !== -1) {
    endedByJson = true;
    tokens.length = json;
  }
  return { tokens, endedByJson, notation };
};

const HEX40 = "a".repeat(40);
const UUID = "11111111-1111-1111-1111-111111111111";
const FILE = "/tmp/sample";
/** The values a placeholder may stand for after a flag whose value is not a plain identifier. */
const FLAG_VALUES: Readonly<Record<string, readonly string[]>> = {
  "--key": ["api_key_sample"],
  "--connection": [UUID, "1", ULID],
  "--provider-organization": ["1"],
  "--team": ["1"],
  "--selections": ['[{"app_name":"slack","app_version":4,"module_ids":["createMessage"]}]'],
  "--request": ["a".repeat(64), ULID],
  "--zone": ["example.com", ULID],
  "--url": ["https://example.com/x"],
  "--parameters-json": ["[]", "{}"],
  "--environment": ["dev", ULID],
  "--change": ["share_prod_keeps_data"],
  "--profile-name": ["sample"],
  "--event-types": ["database.ready,database.slept"],
  "--hostname": ["example.com"],
  "--domain": ["example.com"],
  "--commit": [HEX40],
  "--expected-commit": [HEX40],
  "--restore-commit": [HEX40],
  "--idempotency-key": ["key-1"],
  "--user": ["user_sample"],
  "--profile-user": ["user_sample"],
  "--token-user": ["user_sample"],
  "--directory": [FILE],
  "--out": [FILE],
  "--path": ["/sample"],
  "--statement-file": [FILE],
  "--statements-file": [FILE],
  "--columns-file": [FILE],
  "--headers-file": [FILE],
  "--expected-revision": ["1"],
  "--timeout-ms": ["1000"],
  "--limit": ["1"],
};

/** What a placeholder stands for, from the flag before it and its own name. */
const candidatesFor = (flag: string | undefined, name: string): readonly string[] => {
  const byFlag = flag === undefined ? undefined : FLAG_VALUES[flag];
  if (byFlag !== undefined) return byFlag;
  if (/SHA$/u.test(name)) return [HEX40];
  if (name === "REQUEST_ID") return ["a".repeat(64)];
  if (/KEY$/u.test(name)) return ["key-1"];
  if (/(^|_)URL$/u.test(name)) return ["https://example.com/x"];
  if (/HOST|DOMAIN/u.test(name)) return ["example.com"];
  if (/PATH|FILE|DIR/u.test(name)) return [FILE];
  if (/^(N|NUMBER|SECONDS|LIMIT|COUNT)$/u.test(name)) return ["1"];
  return [ULID, "sample", "SAMPLE_VALUE"];
};

/** A token that stands for a value: a variable, an angle-bracket placeholder or an all-capitals word. */
const placeholderName = (token: string, afterFlag: boolean): string | undefined => {
  const variable = /^"?\$\{?([A-Z][A-Z0-9_]*)\}?"?$/u.exec(token)?.[1];
  if (variable !== undefined) return variable;
  const angle = /^<([A-Za-z_][A-Za-z0-9_ -]*)>$/u.exec(token)?.[1];
  if (angle !== undefined) return angle.toUpperCase().replaceAll(/[ -]/gu, "_");
  return /^[A-Z][A-Z0-9_]+$/u.test(token) || (afterFlag && /^[A-Z]$/u.test(token))
    ? token
    : undefined;
};

interface Slot {
  readonly index: number;
  /** The choices; an optional slot may also be left out, and that choice comes first. */
  readonly choices: readonly (string | undefined)[];
}

/** The command's token list, and where a value may be chosen. */
const slotsOf = (
  command: Command,
  empty: boolean,
): { readonly tokens: readonly string[]; readonly slots: readonly Slot[] } => {
  const tokens: string[] = [];
  const slots: Slot[] = [];
  for (const raw of command.tokens) {
    const flag = tokens.at(-1)?.startsWith("--") ? tokens.at(-1) : undefined;
    const alone = raw.length > 0 && [...raw].every((character) => character === EXPRESSION);
    const token = raw.replaceAll(EXPRESSION, "");
    if (alone) {
      // An expression of its own is the value of the flag before it, or an optional piece.
      slots.push({
        index: tokens.length,
        choices: flag === undefined ? [undefined, ULID] : candidatesFor(flag, ""),
      });
      tokens.push(ULID);
      continue;
    }
    const name = placeholderName(token, flag !== undefined);
    if (name === undefined) {
      tokens.push(token);
      continue;
    }
    // A variable that the Skill's own words allow to be empty must parse empty as well.
    if (empty && EMPTY_ALLOWED.has(name)) tokens.push("");
    else {
      slots.push({ index: tokens.length, choices: candidatesFor(flag, name) });
      tokens.push(token);
    }
  }
  return { tokens, slots };
};

/** Tries the choices of every placeholder until the command parses; refused when none does. */
const resolve = async (
  command: Command,
  empty: boolean,
): Promise<{ readonly argv: string[]; readonly accepted: boolean } | undefined> => {
  const { tokens, slots } = slotsOf(command, empty);
  if (tokens[0] !== "ohmyhost") return undefined;
  const build = (picked: readonly (string | undefined)[]): string[] => {
    const argv = [...tokens];
    const dropped = new Set<number>();
    slots.forEach((slot, position) => {
      const value = picked[position];
      if (value === undefined) dropped.add(slot.index);
      else argv[slot.index] = value;
    });
    return argv.filter((_, index) => !dropped.has(index)).slice(1);
  };
  const first = slots.map((slot) => slot.choices[0]);
  const shown = build(first);
  const walk = async (position: number, picked: (string | undefined)[]): Promise<boolean> => {
    if (position === slots.length) {
      return await accepts(build(picked));
    }
    for (const choice of (slots[position] as Slot).choices)
      if (await walk(position + 1, [...picked, choice])) return true;
    return false;
  };
  return { argv: shown, accepted: await walk(0, []) };
};

const accepts = async (argv: readonly string[]): Promise<boolean> => {
  try {
    const extracted = extractProfileName([...argv, "--json"]);
    await parseWithLinkedProject(extracted.argv, async () => ({ outcome: "none" }));
    return true;
  } catch (error) {
    if (error instanceof InvalidCommandError) return false;
    throw error;
  }
};

const collect = async (): Promise<Printed[]> => {
  const printed: Printed[] = [];
  for (const file of await markdownFiles(join(root, "skills")))
    printed.push(...fromMarkdown(relative(root, file), await readFile(file, "utf8")));
  const typescript = async (path: string, only?: readonly string[]): Promise<void> => {
    printed.push(...fromTypeScript(path, await readFile(join(root, path), "utf8"), only));
  };
  await typescript("packages/contracts/src/problem-policy.ts", ["action", "restAction"]);
  await typescript("apps/product-cli/src/cli.ts");
  await typescript("apps/mcp/src/local-server.ts");
  return printed;
};

describe("commands printed for an agent", () => {
  it("are accepted by the parser that runs them", async () => {
    const refused: string[] = [];
    let checked = 0;
    for (const item of await collect()) {
      for (const command of commandsIn(item.text)) {
        // Runnable: every command of a fenced block, and elsewhere every one that ends with --json.
        if (command.notation || !(item.fenced || command.endedByJson)) continue;
        // A variable that the Skill's own words allow to be empty must parse empty as well.
        const empties = command.tokens.some((token) =>
          [...EMPTY_ALLOWED].some(
            (name) => token.includes(`$${name}`) || token.includes(`\${${name}}`),
          ),
        );
        for (const empty of empties ? [false, true] : [false]) {
          const resolved = await resolve(command, empty);
          // The binding probe is one deliberate exception, and only where it is meant to be printed.
          if (
            resolved === undefined ||
            (resolved.argv.join(" ") === BINDING_PROBE && PROBE_SOURCES.has(item.file))
          )
            continue;
          checked += 1;
          if (!resolved.accepted)
            refused.push(
              `${item.file}:${String(item.line)}: ohmyhost ${resolved.argv.join(" ")}${empty ? "  [empty variable]" : ""}`,
            );
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
    expect(refused).toEqual([]);
  });

  it("holds the binding probe to both of its answers", async () => {
    const probe = ["project", "status", "--json"];
    // With no link in this directory a command that needs a project must name it.
    await expect(
      parseWithLinkedProject(probe, async () => ({ outcome: "none" })),
    ).rejects.toBeInstanceOf(InvalidCommandError);
    const linked = await parseWithLinkedProject(probe, async () => ({
      outcome: "linked",
      projectId: ULID,
      organizationId: null,
    }));
    expect(linked.command).toMatchObject({ kind: "project-status", projectId: ULID });
  });
});
