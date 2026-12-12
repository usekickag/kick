import type { NextConfig } from "next";

const config: NextConfig = {
  ...(process.env.NODE_ENV === "development"
    ? { rewrites: async () => [{ source: "/api/waitlist", destination: "http://127.0.0.1:8787/api/waitlist" }] }
    : { output: "export" }),
  devIndicators: false,
};

export default config;
