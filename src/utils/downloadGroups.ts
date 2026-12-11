import type { DownloadItem } from '../bindings/DownloadItem';

export type DownloadGroup = {
  id: string;
  name: string;
  destination: string;
};

export function downloadGroupOptions(groups: DownloadGroup[]) {
  const names = new Map<string, number>();
  for (const { name } of groups) names.set(name, (names.get(name) ?? 0) + 1);
  return groups.map(({ id, name, destination }) => ({
    id,
    value: `group:${id}`,
    label: names.get(name) === 1 ? name : `${name} · ${destination}`
  }));
}

export type DownloadListEntry =
  | { kind: 'group'; group: DownloadGroup; downloads: DownloadItem[] }
  | { kind: 'download'; download: DownloadItem };

export function groupDownloadList(
  downloads: DownloadItem[],
  groups: DownloadGroup[]
): DownloadListEntry[] {
  const groupsById = new Map(groups.map(group => [group.id, group]));
  const entries: DownloadListEntry[] = [];
  const membersByGroup = new Map<string, DownloadItem[]>();

  for (const download of downloads) {
    const group = download.groupId ? groupsById.get(download.groupId) : undefined;
    if (!group) {
      entries.push({ kind: 'download', download });
      continue;
    }
    const members = membersByGroup.get(group.id);
    if (members) {
      members.push(download);
    } else {
      const firstMembers = [download];
      membersByGroup.set(group.id, firstMembers);
      entries.push({ kind: 'group', group, downloads: firstMembers });
    }
  }

  return entries;
}
