// @ts-check
import { defineConfig } from 'astro/config';

import tailwindcss from '@tailwindcss/vite';
import sitemap from '@astrojs/sitemap';
import vercel from '@astrojs/vercel';
import { posts } from './src/data/blog.js';

const draftBlogPaths = posts
  .filter((p) => p.draft)
  .map((p) => `/blog/${p.slug}/`);

// https://astro.build/config
export default defineConfig({
  // Production domain — drives canonical URLs + sitemap. Point DNS here at launch (Vercel).
  site: 'https://www.regainhopedetox.com',
  adapter: vercel(),
  trailingSlash: 'always',      // clean, consistent URLs e.g. /programs/medical-detox/
  build: { format: 'directory' },
  vite: {
    plugins: [tailwindcss()]
  },
  integrations: [
    sitemap({
      // Keep noindex / robots-disallowed utility pages and draft posts out of the sitemap
      filter: (page) =>
        !page.includes('/api/') &&
        !page.includes('-proposal/') &&
        ![
          '/thank-you/',
          '/privacy/',
          '/notice-of-privacy-practices/',
          '/terms-of-use/',
          '/payment-cancellation-and-refund-policy/',
          '/your-privacy-choices/',
          ...draftBlogPaths,
        ].some((path) => page.endsWith(path)),
    }),
  ],
});
