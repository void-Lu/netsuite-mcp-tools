export interface ActiveProfileState {
  activeProfileId?: string;
  disconnected?: boolean;
}

export interface ActiveProfileStore {
  get(): Promise<ActiveProfileState>;
  update(state: ActiveProfileState): Promise<void>;
}

export const noOpActiveProfileStore: ActiveProfileStore = {
  get: async () => ({}),
  update: async () => undefined
};
