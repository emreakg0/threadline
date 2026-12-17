// Keep all browser API calls on the Vercel origin; never expose server secrets.
const raw = process.env.THREADLINE_BACKEND_ORIGIN;
if (!raw) throw new Error("Set THREADLINE_BACKEND_ORIGIN to the Railway HTTPS service origin.");
const backend = new URL(raw);
if (backend.protocol !== "https:" || backend.pathname !== "/" ||
    backend.username || backend.password || backend.search || backend.hash) {
  throw new Error("THREADLINE_BACKEND_ORIGIN must be an HTTPS origin without credentials or a path.");
}

const webHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" },
];

export const config = {
  framework: "vite",
  installCommand: "corepack pnpm install --frozen-lockfile --prod=false",
  buildCommand: "corepack pnpm --filter @workspace/productivity-app build",
  outputDirectory: "artifacts/productivity-app/dist/public",
  rewrites: [
    { source: "/api/:path*", destination: `${backend.origin}/api/:path*` },
    { source: "/demo", destination: "/index.html" },
    { source: "/privacy", destination: "/index.html" },
    { source: "/terms", destination: "/index.html" },
  ],
  headers: [
    { source: "/:path*", headers: webHeaders },
    { source: "/api/:path*", headers: [{ key: "Cache-Control", value: "no-store" }] },
  ],
};
