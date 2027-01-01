// The team files module's `team-files-queries` port
// (`types/modules/ports/team-files-queries.ts`, ADR-0262): team files for a
// module that only reads them. The Files page finds the file a link names
// through it (`hooks/files-library/use-files-deep-link.ts`).

import type { TeamFilesQueries } from "@/types/modules/ports/team-files-queries"

import { createTeamFilesQueries } from "../queries"

export const port: TeamFilesQueries = createTeamFilesQueries()
