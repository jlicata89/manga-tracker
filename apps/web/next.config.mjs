export default {
  poweredByHeader: false,
  devIndicators: false,
  async rewrites() {
    return [
      {
        source: "/api/v1/:path*",
        destination:
          (process.env.API_BASE_URL || "http://api:3001") + "/api/v1/:path*",
      },
    ];
  },
};
