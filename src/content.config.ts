import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

const blog = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/blog" }),
  schema: z.object({
    title: z.string(),
    // Título curto para o <title> (Google); o layout acrescenta " | Maia".
    seoTitle: z.string().max(53).optional(),
    description: z.string(),
    publishDate: z.date(),
    audience: z.enum(["investidores", "empresas"]),
  }),
});

export const collections = { blog };
