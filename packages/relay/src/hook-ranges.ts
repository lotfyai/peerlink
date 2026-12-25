// Made by scripts/hook-ranges.mjs on 2026-12-25 from each service's own list. Do not change it by hand: run the script.
// The networks from which each service sends its webhooks (src/hook-gate.ts uses them).
export const RANGES_READ = "2026-12-25";

export const HOOK_RANGES = {
  "github": {
    "page": "https://docs.github.com/en/rest/meta/meta",
    "ranges": [
      "140.82.112.0/20",
      "143.55.64.0/20",
      "185.199.108.0/22",
      "192.30.252.0/22",
      "2606:50c0::/32",
      "2a0a:a440::/29",
      "9.234.106.48/28",
      "9.234.98.160/28",
      "9.234.98.176/28"
    ]
  },
  "stripe": {
    "page": "https://docs.stripe.com/ips#webhook-notifications",
    "ranges": [
      "13.235.122.149",
      "13.235.14.237",
      "18.211.135.69",
      "3.120.168.93",
      "3.130.192.231",
      "3.18.12.63",
      "3.69.109.8",
      "35.154.171.200",
      "35.157.207.129",
      "52.15.183.38",
      "54.187.174.169",
      "54.187.205.235",
      "54.187.216.72",
      "54.88.130.119",
      "54.88.130.237"
    ]
  },
  "linear": {
    "page": "https://linear.app/docs/security",
    "ranges": [
      "34.134.222.122/32",
      "34.140.253.14/32",
      "34.185.239.137/32",
      "34.186.126.124/32",
      "34.38.87.206/32",
      "34.48.40.158/32",
      "34.60.255.158/32",
      "34.62.119.29/32",
      "35.196.141.51/32",
      "35.222.25.142/32",
      "35.231.147.226/32",
      "35.236.218.67/32",
      "35.243.134.228/32",
      "35.246.206.27/32",
      "35.246.210.220/32"
    ]
  },
  "sentry": {
    "page": "https://docs.sentry.io/security-legal-pii/security/ip-ranges/",
    "ranges": [
      "104.155.149.19/32",
      "104.155.159.182/32",
      "130.211.230.102/32",
      "34.141.31.19/32",
      "34.141.4.162/32",
      "34.61.215.243/32",
      "34.71.103.17/32",
      "35.184.238.160/32",
      "35.222.255.47/32",
      "35.234.78.236/32"
    ]
  },
  "gitlab": {
    "page": "https://docs.gitlab.com/user/gitlab_com/#ip-range",
    "ranges": [
      "34.74.226.0/24",
      "34.74.90.64/28"
    ]
  }
} as const satisfies Record<string, { page: string; ranges: readonly string[] }>;
