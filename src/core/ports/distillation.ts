import type { DistillationJob } from "../../contracts/distillation.js";
import type { MaintenanceReadonly } from "../../contracts/maintenance.js";

export type DistillationJobView = MaintenanceReadonly<DistillationJob>;

export interface DistillationJobReader {
  listDistillationJobs(stateRoot: string, accountId?: string, includeRetired?: boolean): Promise<readonly DistillationJobView[]>;
}
