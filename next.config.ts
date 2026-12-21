import type { NextConfig } from "next";
import bundleAnalyzer from "@next/bundle-analyzer";
// The shop's own public Blob store, listed exactly (not the wildcard) below.
// Relative import so it resolves the same under Next's config loader, tsx and tsc.
import { PUBLIC_BLOB_STORE_HOST } from "./lib/blob-store-host";

const scriptSrcDirectives = [
  "'self'",
  "'unsafe-inline'",
  ...(process.env.NODE_ENV === "development" ? ["'unsafe-eval'"] : []),
  "https://www.googletagmanager.com",
  "https://static.line-scdn.net",
];

const securityHeaders = [
  // Prevent MIME type sniffing
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Prevent clickjacking from external sites (SAMEORIGIN allows our own iframe print)
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  // Legacy XSS filter (IE/old browsers)
  { key: "X-XSS-Protection", value: "1; mode=block" },
  // Control referrer info
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Disable unused browser features
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(self), interest-cohort=()",
  },
  // Force HTTPS (production only — safe to include, browsers ignore on HTTP)
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  // Content Security Policy
  {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      // Next.js requires unsafe-inline for hydration scripts; unsafe-eval is dev-only.
      `script-src ${scriptSrcDirectives.join(" ")}`,
      // Tailwind uses inline styles
      "style-src 'self' 'unsafe-inline'",
      // Allow images from self, Vercel Blob CDN, analytics pixels, data URIs, and OpenStreetMap tiles
      `img-src 'self' data: blob: https://${PUBLIC_BLOB_STORE_HOST} https://www.googletagmanager.com https://www.google-analytics.com https://*.line-scdn.net https://*.tile.openstreetmap.org`,
      "font-src 'self' data:",
      // Allow API calls to Supabase and Google Analytics collection endpoints.
      "connect-src 'self' https://*.supabase.co https://*.supabase.in https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com https://api.line.me https://liff.line.me https://*.line-scdn.net https://nominatim.openstreetmap.org",
      // Allow local compression workers without allowing external worker scripts.
      "worker-src 'self' blob:",
      // Allow trusted iframe embeds such as Google Maps on the storefront
      "frame-src 'self' https://www.google.com https://maps.google.com",
      // Allow embedding only from same origin (for iframe print from admin)
      "frame-ancestors 'self'",
      // Restrict base tag hijacking
      "base-uri 'self'",
      // Restrict form submissions to same origin
      "form-action 'self'",
    ].join("; "),
  },
];

// Only invoke the analyzer wrapper when explicitly requested. Calling it on every
// build (even when disabled) has been observed to break Vercel's modifyConfig step
// when @next/bundle-analyzer and next versions are out of sync.
const withBundleAnalyzer =
  process.env.ANALYZE === "true"
    ? bundleAnalyzer({ enabled: true, openAnalyzer: false })
    : <T,>(config: T): T => config;

const nextConfig: NextConfig = {
  // Remove X-Powered-By header (hides tech stack from attackers)
  poweredByHeader: false,

  // Keep Prisma packages as a SINGLE runtime instance instead of letting webpack
  // bundle (and duplicate) them. The driver-adapter raw-SQL path builds queries
  // via `Sql` from @prisma/client-runtime-utils and splices nested fragments with
  // an `instanceof Sql` check. If that package is bundled into more than one chunk
  // the check fails across copies, so `Prisma.join(...)` interpolated into
  // `$executeRaw` is treated as a scalar bind value — emitting `FROM (VALUES $2)`
  // and a "syntax error at or near $2" (only in the production bundle; dev/source
  // has a single copy). Externalizing forces one `require()` instance.
  serverExternalPackages: [
    "@prisma/client",
    "@prisma/client-runtime-utils",
    "@prisma/adapter-pg",
    // exceljs loads unzipper, pinned to the patched 0.12.5 in package.json "overrides". That version has an
    // optional require("@aws-sdk/client-s3") we never reach and do not install; bundling it fails the build.
    "exceljs",
  ],

  // The product OG-image route reads its Thai fonts off the filesystem at runtime
  // via `path.join(process.cwd(), ...)`. Next.js file-tracing (nft) cannot statically
  // see that dynamically-built path, so the .ttf files are NOT bundled into the
  // Vercel serverless function — readFile then throws ENOENT and the route 500s.
  // Force-include the font directory for that route's lambda.
  //
  // Both key and value must be bracket-free globs: `[productSlug]` is a glob
  // character class, so a pattern containing literal brackets never matches. The
  // key uses `*` (matches the single dynamic segment) and the fonts live in the
  // bracket-free lib/og-fonts directory.
  outputFileTracingIncludes: {
    "/product/*/opengraph-image": [
      "./lib/og-fonts/*.ttf",
      "./lib/og-assets/logo.png",
    ],
    // The shop logo is read off the filesystem by lib/og-logo.ts and drawn into
    // every satori card, so it must be traced into each OG route's lambda.
    // Files under public/ are CDN-served and not reliably present there.
    "/opengraph-image": ["./lib/og-fonts/*.ttf", "./lib/og-assets/logo.png"],
    "/about/opengraph-image": ["./lib/og-fonts/*.ttf", "./lib/og-assets/logo.png"],
    "/faq/opengraph-image": ["./lib/og-fonts/*.ttf", "./lib/og-assets/logo.png"],
    "/knowledge/opengraph-image": ["./lib/og-assets/logo.png"],
    "/knowledge/*/opengraph-image": ["./lib/og-assets/logo.png"],
    "/products/*/opengraph-image": ["./lib/og-fonts/*.ttf", "./lib/og-assets/logo.png"],
    "/products/*/*/opengraph-image": ["./lib/og-fonts/*.ttf", "./lib/og-assets/logo.png"],
  },

  experimental: {
    // Vercel Pro supports more CPU resources during build — increased from 1.
    cpus: 4,
    webpackMemoryOptimizations: true,
    serverActions: {
      // Keep server action payloads tight to protect upload performance.
      bodySizeLimit: "3mb",
    },
    // Vercel Pro can handle higher prerender concurrency without pool exhaustion.
    staticGenerationRetryCount: 2,
    staticGenerationMaxConcurrency: 4,
    staticGenerationMinPagesPerWorker: 40,
    // (instrumentation.ts runs by default in Next.js 16 — the old
    // experimental.instrumentationHook flag is no longer needed.)
  },

  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },

  async redirects() {
    return [
      {
        source: "/:path*",
        has: [
          {
            type: "host",
            value: "sriwanparts.com",
          },
        ],
        destination: "https://www.sriwanparts.com/:path*",
        permanent: true,
        basePath: false,
      },
      // Retired homepage design variants. They used to be real pages, so the
      // 308 stays for any surviving inbound link (they are also disallowed in
      // robots.ts). Handled here rather than by two app/home*/page.tsx routes
      // that each existed only to call permanentRedirect("/") — same 308, but
      // resolved at the edge instead of booting a React render to emit it.
      //
      // /home2 is deliberately NOT in this list: it is a live page again
      // (app/home2), kept out of search results by its own robots metadata and
      // by the robots.ts disallow rule rather than by a redirect.
      {
        source: "/:variant(home3|home4)",
        destination: "/",
        permanent: true,
      },
    ];
  },

  images: {
    formats: ["image/avif", "image/webp"],
    minimumCacheTTL: 2678400,
    // Allow next/image to optimize public Vercel Blob assets directly (the Blob
    // public CDN survives deployments, unlike the per-deploy /img route cache).
    // Supabase is intentionally NOT listed here — Supabase-backed images are still
    // served render-time through the same-origin /img proxy.
    remotePatterns: [
      {
        protocol: "https",
        hostname: PUBLIC_BLOB_STORE_HOST,
        pathname: "/**",
      },
    ],
  },
};

export default withBundleAnalyzer(nextConfig);
