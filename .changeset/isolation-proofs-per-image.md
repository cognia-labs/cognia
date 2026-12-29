---
"cognia-next": minor
---

A Host shared by an organization can prove isolation for more than its default image. Each image has its own proof with the agent bundle it runs with, so projects can use other images from the catalog, an image the repository declares, or a bundle they pinned. The image catalog marks images without a valid proof, and a run that has none is refused before it starts, with the reason. Operators name the image and the bundle as extra arguments of `probe-organization.mjs`.
