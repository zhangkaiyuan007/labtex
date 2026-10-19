// The project detail (files, settings, my role) from the shared query cache. The key and the cached shape are
// WP0's (`qk.project(id)` holds a ProjectDetail); WP3 fills and patches the same entry, so the editor only
// reads it, fetching it itself when the editor mounts before anyone else asked.

import { useQuery } from '@tanstack/react-query';
import type { ProjectDetail } from '@labtex/shared';
import { apiWith } from '../../app/api.ts';
import { qk } from '../../app/query.ts';

export function useProjectDetail(projectId: number): ProjectDetail | undefined {
  return useQuery({
    queryKey: qk.project(projectId),
    queryFn: async ({ signal }): Promise<ProjectDetail> => (await apiWith('GET /api/projects/:projectId', { projectId }, { signal })).project,
  }).data;
}
