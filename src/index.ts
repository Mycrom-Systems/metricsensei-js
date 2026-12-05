/**
 * Metric Sensei for JavaScript and TypeScript: the Admin API and the API/MCP Gateway.
 *
 *     import { MetricSensei } from "@metricsensei/sdk";
 *
 *     const ms = new MetricSensei({ keyId: "msk_u_...", secret: process.env.METRICSENSEI_SECRET, client: "acme" });
 *     for await (const client of ms.admin.iterClients()) console.log(client.client, client.name);
 *     console.log(await ms.gateway.listConnections());
 *
 * This package is generated from the two APIs' contracts; ADMIN_API_VERSION and GATEWAY_API_VERSION are
 * the versions it was made for and pins.
 */

import { AdminClient } from "./admin.ts";
import { credentialsFrom } from "./auth.ts";
import type { ClientOptions } from "./core.ts";
import { GatewayClient } from "./gateway.ts";

export * from "./auth.ts";
export * from "./core.ts";
export * from "./admin.ts";
export * from "./gateway.ts";
export type * as AdminTypes from "./admin-types.ts";
export type * as GatewayTypes from "./gateway-types.ts";

/** The version of the Admin API this SDK was generated for. */
export const ADMIN_API_VERSION = "2026-12-03";
/** The version of the API/MCP Gateway this SDK was generated for. */
export const GATEWAY_API_VERSION = "2026-12-05";

/** Options for both APIs behind one sign-in. */
export interface MetricSenseiOptions extends Omit<ClientOptions, "baseUrl" | "version"> {
  /** The Admin API's address, if not production. */
  adminUrl?: string;
  /** The gateway's address, if not production. */
  gatewayUrl?: string;
  /** The Admin API version to pin (left out: the one this SDK was generated for; null: the latest). */
  adminVersion?: string | null;
  /** The gateway version to pin (left out: the one this SDK was generated for; null: the latest). */
  gatewayVersion?: string | null;
}

/**
 * Both APIs behind one sign-in: `admin` (the Admin API) and `gateway` (the API/MCP Gateway). They share the
 * credentials, so a key ID and secret is swapped once for a token that both use.
 */
export class MetricSensei {
  readonly admin: AdminClient;
  readonly gateway: GatewayClient;
  private readonly options: MetricSenseiOptions;

  constructor(options: MetricSenseiOptions) {
    const credentials = credentialsFrom(options ?? {});
    const { token: _token, keyId: _keyId, secret: _secret, ...kept } = options ?? {};
    this.options = { ...kept, credentials };
    const { adminUrl, gatewayUrl, adminVersion, gatewayVersion, ...shared } = this.options;
    this.admin = new AdminClient({ ...shared, baseUrl: adminUrl, version: adminVersion });
    this.gateway = new GatewayClient({ ...shared, baseUrl: gatewayUrl, version: gatewayVersion });
  }

  /** The same sign-in and settings, with the gateway reading another client's data. */
  forClient(client: string): MetricSensei {
    return new MetricSensei({ ...this.options, client });
  }
}
