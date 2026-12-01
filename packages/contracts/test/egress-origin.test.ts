import { describe, expect, it } from "vitest";

import { isCustomerEgressOrigin, isDnsEgressOrigin } from "../src/egress-origin.js";
import {
  CONFIGURATION_EXPECTATIONS,
  OhmyhostConfigError,
  parseOhmyhostConfigYaml,
} from "../src/index.js";

const LONGEST_LABEL = `https://${"a".repeat(63)}.example.com`;
const OVERLONG_LABEL = `https://${"a".repeat(64)}.example.com`;

describe("egress origin rule", () => {
  it.each([
    "https://api.example.com",
    "https://a.b",
    "https://xn--bcher-kva.example",
    LONGEST_LABEL,
  ])("admits the public DNS origin %s", (origin) => {
    expect(isDnsEgressOrigin(origin)).toBe(true);
    expect(isCustomerEgressOrigin(origin)).toBe(true);
  });

  it.each([
    "https://my_api.example.com",
    "https://example.com.",
    "https://intranet",
    OVERLONG_LABEL,
    "https://a.-b.example",
    "https://b-.example",
    "https://a..example",
    "https://API.example.com",
    "https://api.example.com:8443",
    "https://api.example.com/",
    "https://user@api.example.com",
    "http://api.example.com",
    "https://127.0.0.1",
    "https://[::1]",
    "https://app.localhost",
    "https://service.internal",
    "https://device.local",
    "https://printer.lan",
    "https://nas.home.arpa",
    "https://laptop.localdomain",
    "https://intranet.corp",
  ])("refuses %s under the DNS rule", (origin) => {
    expect(isDnsEgressOrigin(origin)).toBe(false);
    expect(isCustomerEgressOrigin(origin)).toBe(false);
  });

  it.each([
    "https://ohmyho-storage-gateway-production.your-omh-account.workers.dev",
    "https://ohmyho.st",
    "https://app.ohmyho.st",
    "https://connect.ohmyho.st",
    "https://dev.connect.ohmyho.st",
    "https://omh.st",
    "https://demo.preview.omh.st",
    "https://api.cloudflare.com",
  ])("reserves the platform origin %s for platform use", (gateway) => {
    expect(isDnsEgressOrigin(gateway)).toBe(true);
    expect(isCustomerEgressOrigin(gateway)).toBe(false);
  });

  it("refuses values that are not strings", () => {
    expect(isDnsEgressOrigin(undefined)).toBe(false);
    expect(isDnsEgressOrigin(new URL("https://api.example.com"))).toBe(false);
    expect(isCustomerEgressOrigin(null)).toBe(false);
  });

  it("reports exact field paths in OhmyhostConfigError for invalid egress origins and healthchecks", () => {
    let egressError: unknown;
    try {
      parseOhmyhostConfigYaml(`version: 1
project: demo
build:
  install: pnpm install --frozen-lockfile
  command: pnpm run build
  output: dist
runtime:
  mode: static
  healthcheck: /
  egress:
    allow:
      - https://api.example.com
      - https://api.example.com/v1
`);
    } catch (error) {
      egressError = error;
    }
    expect(egressError).toBeInstanceOf(OhmyhostConfigError);
    expect((egressError as OhmyhostConfigError).fields).toEqual([
      { path: "/runtime/egress/allow/1", expected: CONFIGURATION_EXPECTATIONS.egress },
    ]);

    let healthError: unknown;
    try {
      parseOhmyhostConfigYaml(`version: 1
project: demo
build:
  install: pnpm install --frozen-lockfile
  command: pnpm run build
  output: dist
runtime:
  mode: static
  healthcheck: /health?bad=1
`);
    } catch (error) {
      healthError = error;
    }
    expect(healthError).toBeInstanceOf(OhmyhostConfigError);
    expect((healthError as OhmyhostConfigError).fields).toEqual([
      { path: "/runtime/healthcheck", expected: CONFIGURATION_EXPECTATIONS.healthcheck },
    ]);
  });
});
