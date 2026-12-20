// @ts-check
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: "https://statementkit.online",
  trailingSlash: "ignore",
  integrations: [sitemap()]
});