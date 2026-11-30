import dns from "node:dns/promises";
import net from "node:net";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { WebFetchConfig } from "../../config/schema.js";

/**
 * Checks whether an IPv4 or IPv6 address belongs to a private, loopback, link-local,
 * multicast, or reserved range (SSRF protection per PRD FR-4).
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();

  // IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (normalized.startsWith("::ffff:")) {
    const v4 = normalized.slice(7);
    if (net.isIPv4(v4)) return isPrivateOrReservedIp(v4);
  }

  if (net.isIPv4(normalized)) {
    const parts = normalized.split(".").map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0) return true; // 192.0.0.0/24 & 192.0.2.0/24
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  if (net.isIPv6(normalized)) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // fc00::/7 ULA
    if (
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb")
    ) {
      return true; // fe80::/10 link-local
    }
    if (normalized.startsWith("ff")) return true; // multicast
    return false;
  }

  return true;
}

export async function assertUrlSafeForFetch(
  rawUrl: string,
  opts: {
    allowPrivateHosts: string[];
    allowedDomains?: string[];
    blockedDomains?: string[];
  },
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }

  const host = parsed.hostname.toLowerCase();

  if (opts.allowedDomains && opts.allowedDomains.length > 0) {
    const allowed = opts.allowedDomains.some((d) => {
      const clean = d.toLowerCase().replace(/^\*\./, "");
      return host === clean || host.endsWith("." + clean);
    });
    if (!allowed) {
      throw new Error(`Domain "${host}" is not in allowed_domains`);
    }
  }

  if (opts.blockedDomains && opts.blockedDomains.length > 0) {
    const blocked = opts.blockedDomains.some((d) => {
      const clean = d.toLowerCase().replace(/^\*\./, "");
      return host === clean || host.endsWith("." + clean);
    });
    if (blocked) {
      throw new Error(`Domain "${host}" is blocked by blocked_domains`);
    }
  }

  const explicitlyAllowedPrivate = opts.allowPrivateHosts.some(
    (h) => h.toLowerCase() === host,
  );
  if (explicitlyAllowedPrivate) {
    return parsed;
  }

  // Reject direct private IPs
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`SSRF blocked: private/reserved IP address "${host}"`);
    }
    return parsed;
  }

  if (host === "localhost" || host.endsWith(".localhost") || host === "host.docker.internal") {
    throw new Error(`SSRF blocked: private host "${host}"`);
  }

  // Resolve DNS and check every returned IP
  const records = await dns.lookup(host, { all: true });
  if (records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${host}"`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(
        `SSRF blocked: "${host}" resolves to private/reserved IP "${rec.address}"`,
      );
    }
  }

  return parsed;
}

export function htmlToMarkdown(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n")
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n")
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n")
    .replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)")
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1")
    .replace(/<(p|div|br|tr|section|article|header|footer)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export class WebFetchService {
  constructor(private readonly config: WebFetchConfig) {}

  isEnabled(): boolean {
    return this.config.enabled;
  }

  async fetchUrl(params: {
    url: string;
    extractMode?: "markdown" | "text" | "raw";
    allowedDomains?: string[];
    blockedDomains?: string[];
    signal?: AbortSignal;
  }): Promise<{ url: string; status: number; contentType: string; content: string; truncated: boolean }> {
    if (!this.config.enabled) {
      throw new Error("web_fetch is disabled on this server");
    }

    let currentUrl = params.url;
    let response: Response | undefined;

    // Manually follow up to 5 redirects so each hop passes SSRF validation
    for (let redirects = 0; redirects < 5; redirects++) {
      await assertUrlSafeForFetch(currentUrl, {
        allowPrivateHosts: this.config.allow_private_hosts,
        allowedDomains: params.allowedDomains,
        blockedDomains: params.blockedDomains,
      });

      const timeoutSig = AbortSignal.timeout(this.config.timeout_ms);
      const sig = params.signal ? AbortSignal.any([timeoutSig, params.signal]) : timeoutSig;
      const res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": "LocalAgentHarness/0.1 (+web_fetch)",
          Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
        },
        signal: sig,
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) {
          response = res;
          break;
        }
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      response = res;
      break;
    }

    if (!response) {
      throw new Error("Too many redirects");
    }

    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let truncated = false;

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (totalBytes + value.byteLength > this.config.max_bytes) {
          const remaining = this.config.max_bytes - totalBytes;
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    }

    const rawText = Buffer.concat(chunks).toString("utf8");
    const mode = params.extractMode ?? this.config.extract_mode;
    let content = rawText;
    if (contentType.includes("text/html") && mode !== "raw") {
      content = htmlToMarkdown(rawText);
    }

    return {
      url: currentUrl,
      status: response.status,
      contentType,
      content,
      truncated,
    };
  }
}

export function createWebFetchTool(
  service: WebFetchService,
  resolvePolicy: (conversationId: string) => Promise<{
    allowedDomains?: string[];
    blockedDomains?: string[];
  }>,
) {
  return defineTool({
    name: "web_fetch",
    description:
      "Fetch a public HTTP/HTTPS URL and extract readable text or markdown (runs on the Brain side with SSRF protection; does not start the sandbox).",
    parameters: obj({
      url: str({ description: "HTTP or HTTPS URL to fetch" }),
      extract_mode: opt(str({ description: "Optional extraction mode: markdown | text | raw" })),
    }),
    replay: "safe",
    async execute(args, api, context) {
      const policy = await resolvePolicy(String(api.conversationId));
      const extractMode =
        args.extract_mode === "raw" || args.extract_mode === "text" || args.extract_mode === "markdown"
          ? args.extract_mode
          : undefined;
      const result = await service.fetchUrl({
        url: args.url,
        extractMode,
        allowedDomains: policy.allowedDomains,
        blockedDomains: policy.blockedDomains,
        signal: context.abortSignal,
      });

      const header = `URL: ${result.url}\nStatus: ${result.status}\nContent-Type: ${result.contentType}${result.truncated ? "\n[Truncated at max_bytes]" : ""}\n\n`;
      return {
        output: [{ type: "text", text: header + result.content }],
        details: {
          url: result.url,
          status: result.status,
          contentType: result.contentType,
          truncated: result.truncated,
        },
      };
    },
  });
}
