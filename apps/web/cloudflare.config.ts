import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "meatfirewall-web",
		compatibilityDate: "2026-12-22",
		observability: {
			enabled: true,
			traces: {
				enabled: true,
			},
		},
		assets: {
			notFoundHandling: "404-page",
		},
		domains: ["www.meatfirewall.com", "meatfirewall.com"],
	},
});
