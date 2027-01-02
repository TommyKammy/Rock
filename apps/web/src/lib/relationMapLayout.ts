import type { Tone } from '@/ui/kit';

export type ContactRoleKey = 'decision_maker' | 'champion' | 'influencer' | 'evaluator' | 'procurement' | 'other';

export const ROLE_KEYS: readonly ContactRoleKey[] = [
  'decision_maker',
  'champion',
  'influencer',
  'evaluator',
  'procurement',
  'other',
];

export const ROLE_LABELS: Record<ContactRoleKey, string> = {
  decision_maker: '決裁者',
  champion: '推進者',
  influencer: '影響力あり',
  evaluator: '評価者',
  procurement: '購買・法務',
  other: 'その他',
};

export const ROLE_BADGE_TONE: Record<ContactRoleKey, Tone> = {
  decision_maker: 'red',
  champion: 'green',
  influencer: 'blue',
  evaluator: 'blue',
  procurement: 'yellow',
  other: 'plain',
};

export type RelationMapContact = {
  id: string;
  name: string;
  ownerId: string;
  version: number;
  anonymized: boolean;
  title?: string;
  department?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  isPrimary?: boolean;
  reportsToContactId?: string | null;
  reportsToStatus?: 'none' | 'active' | 'archived';
  archivedManager?: { id: string; name: string };
};

export type RelationMapDealSummary = {
  id: string;
  name: string;
  stage: string;
};

export type RelationMapSelectedDeal = {
  id: string;
  name: string;
  stage: string;
  canEditRoles: boolean;
  contactRolesToken?: string;
};

export type RelationMapRole = {
  id: string;
  dealId: string;
  contactId: string;
  contactName: string;
  contactTitle?: string;
  contactDepartment?: string;
  contactEmail?: string;
  role: ContactRoleKey;
  isPrimary: boolean;
  note: string;
  anonymized: boolean;
  accountId?: string;
  accountName?: string;
};

export type RelationMapResponse = {
  account: { id: string; name: string };
  canReadReportsTo: boolean;
  canEditReportsTo: boolean;
  contacts: RelationMapContact[];
  deals: RelationMapDealSummary[];
  selectedDeal: RelationMapSelectedDeal | null;
  inAccountRoles: RelationMapRole[];
  externalRoles: RelationMapRole[];
};

export const NODE_WIDTH = 216;
export const NODE_HEIGHT = 88;
const H_GAP = 20;
const V_GAP = 44;
const PAD = 16;

export type LayoutNode =
  | {
    key: string;
    kind: 'contact';
    contact: RelationMapContact;
    depth: number;
    x: number;
    y: number;
  }
  | {
    key: string;
    kind: 'archived_manager';
    managerId: string;
    name: string;
    depth: number;
    x: number;
    y: number;
  };

export type LayoutEdge = {
  key: string;
  fromKey: string;
  toKey: string;
  path: string;
};

export type RelationMapLayout = {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  width: number;
  height: number;
  orderedContacts: RelationMapContact[];
  depthByContactId: Map<string, number>;
};

type TreeItem =
  | { key: string; kind: 'contact'; contact: RelationMapContact; children: TreeItem[]; subtreeWidth: number }
  | { key: string; kind: 'archived_manager'; managerId: string; name: string; children: TreeItem[]; subtreeWidth: number };

const ARCHIVED_PREFIX = 'archived:';

/** Returns all visible descendants of `rootId` (and `rootId` itself) to filter out obvious cycles in the manager dropdown. */
export function visibleDescendantIds(contacts: RelationMapContact[], rootId: string): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const c of contacts) {
    if (c.reportsToStatus === 'active' && c.reportsToContactId) {
      const list = childrenByParent.get(c.reportsToContactId) ?? [];
      list.push(c.id);
      childrenByParent.set(c.reportsToContactId, list);
    }
  }
  const blocked = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (blocked.has(cur)) continue;
    blocked.add(cur);
    const kids = childrenByParent.get(cur) ?? [];
    for (const k of kids) {
      if (!blocked.has(k)) stack.push(k);
    }
  }
  return blocked;
}

/**
 * Deterministic tree layout for the contact reporting hierarchy with zero external dependencies.
 * Defends against unexpected cycles and groups subordinates under archived managers as read-only placeholder nodes.
 */
export function buildRelationMapLayout(
  contacts: RelationMapContact[],
  canReadReportsTo: boolean,
): RelationMapLayout {
  if (contacts.length === 0) {
    return {
      nodes: [],
      edges: [],
      width: NODE_WIDTH + PAD * 2,
      height: NODE_HEIGHT + PAD * 2,
      orderedContacts: [],
      depthByContactId: new Map(),
    };
  }

  if (!canReadReportsTo) {
    const cols = Math.min(3, Math.max(1, contacts.length));
    const rows = Math.ceil(contacts.length / cols);
    const nodes: LayoutNode[] = contacts.map((contact, idx) => ({
      key: contact.id,
      kind: 'contact',
      contact,
      depth: 0,
      x: PAD + (idx % cols) * (NODE_WIDTH + H_GAP),
      y: PAD + Math.floor(idx / cols) * (NODE_HEIGHT + 16),
    }));
    const depthByContactId = new Map(contacts.map((c) => [c.id, 0]));
    return {
      nodes,
      edges: [],
      width: PAD * 2 + cols * NODE_WIDTH + (cols - 1) * H_GAP,
      height: PAD * 2 + rows * NODE_HEIGHT + (rows - 1) * 16,
      orderedContacts: [...contacts],
      depthByContactId,
    };
  }

  const byId = new Map<string, RelationMapContact>();
  for (const c of contacts) byId.set(c.id, c);

  const itemByKey = new Map<string, TreeItem>();
  const parentKeyByChildKey = new Map<string, string>();
  const archivedManagers = new Map<string, string>();

  for (const c of contacts) {
    itemByKey.set(c.id, { key: c.id, kind: 'contact', contact: c, children: [], subtreeWidth: NODE_WIDTH });
  }

  for (const c of contacts) {
    if (c.reportsToStatus === 'active' && c.reportsToContactId && byId.has(c.reportsToContactId) && c.reportsToContactId !== c.id) {
      parentKeyByChildKey.set(c.id, c.reportsToContactId);
    } else if (c.reportsToStatus === 'archived' && c.archivedManager) {
      const mKey = `${ARCHIVED_PREFIX}${c.archivedManager.id}`;
      if (!archivedManagers.has(c.archivedManager.id)) {
        archivedManagers.set(c.archivedManager.id, c.archivedManager.name);
        itemByKey.set(mKey, {
          key: mKey,
          kind: 'archived_manager',
          managerId: c.archivedManager.id,
          name: c.archivedManager.name,
          children: [],
          subtreeWidth: NODE_WIDTH,
        });
      }
      parentKeyByChildKey.set(c.id, mKey);
    }
  }

  // Deterministic order: archived manager groups sorted by name/id, then contacts in server order.
  const orderedKeys: string[] = [
    ...[...archivedManagers.entries()]
      .sort((a, b) => a[1].localeCompare(b[1], 'ja') || a[0].localeCompare(b[0]))
      .map(([id]) => `${ARCHIVED_PREFIX}${id}`),
    ...contacts.map((c) => c.id),
  ];

  // Attach children while skipping edges that would introduce a cycle.
  const createsCycle = (parentKey: string, childKey: string): boolean => {
    let cur: string | undefined = parentKey;
    const seen = new Set<string>([childKey]);
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = parentKeyByChildKey.get(cur);
    }
    return false;
  };

  const rootKeys: string[] = [];
  for (const key of orderedKeys) {
    const parentKey = parentKeyByChildKey.get(key);
    if (parentKey && itemByKey.has(parentKey) && !createsCycle(parentKey, key)) {
      itemByKey.get(parentKey)!.children.push(itemByKey.get(key)!);
    } else {
      rootKeys.push(key);
    }
  }

  // Cycle-safe subtree width computation (memoized).
  const widthVisited = new Set<string>();
  const measure = (item: TreeItem): number => {
    if (widthVisited.has(item.key)) return NODE_WIDTH;
    widthVisited.add(item.key);
    if (item.children.length === 0) {
      item.subtreeWidth = NODE_WIDTH;
      return NODE_WIDTH;
    }
    const childrenWidth = item.children.reduce((sum, ch) => sum + measure(ch), 0) + (item.children.length - 1) * H_GAP;
    item.subtreeWidth = Math.max(NODE_WIDTH, childrenWidth);
    return item.subtreeWidth;
  };

  const roots = rootKeys.map((k) => itemByKey.get(k)!);
  for (const r of roots) measure(r);

  const nodes: LayoutNode[] = [];
  const edges: LayoutEdge[] = [];
  const orderedContacts: RelationMapContact[] = [];
  const depthByContactId = new Map<string, number>();
  const placed = new Set<string>();
  let maxDepth = 0;

  const place = (item: TreeItem, leftX: number, depth: number) => {
    if (placed.has(item.key)) return;
    placed.add(item.key);
    if (depth > maxDepth) maxDepth = depth;
    const x = leftX + (item.subtreeWidth - NODE_WIDTH) / 2;
    const y = PAD + depth * (NODE_HEIGHT + V_GAP);
    if (item.kind === 'contact') {
      nodes.push({ key: item.key, kind: 'contact', contact: item.contact, depth, x, y });
      orderedContacts.push(item.contact);
      depthByContactId.set(item.contact.id, depth);
    } else {
      nodes.push({ key: item.key, kind: 'archived_manager', managerId: item.managerId, name: item.name, depth, x, y });
    }
    if (item.children.length > 0) {
      const totalChildWidth = item.children.reduce((sum, ch) => sum + ch.subtreeWidth, 0) + (item.children.length - 1) * H_GAP;
      let cursorX = leftX + (item.subtreeWidth - totalChildWidth) / 2;
      const fromX = x + NODE_WIDTH / 2;
      const fromY = y + NODE_HEIGHT;
      const midY = fromY + V_GAP / 2;
      for (const ch of item.children) {
        if (!placed.has(ch.key)) {
          const toX = cursorX + ch.subtreeWidth / 2;
          const toY = PAD + (depth + 1) * (NODE_HEIGHT + V_GAP);
          edges.push({
            key: `${item.key}->${ch.key}`,
            fromKey: item.key,
            toKey: ch.key,
            path: `M ${fromX} ${fromY} V ${midY} H ${toX} V ${toY}`,
          });
          place(ch, cursorX, depth + 1);
        }
        cursorX += ch.subtreeWidth + H_GAP;
      }
    }
  };

  let rootCursorX = PAD;
  for (const r of roots) {
    place(r, rootCursorX, 0);
    rootCursorX += r.subtreeWidth + H_GAP;
  }

  // Fallback for any disconnected cycle node not yet placed.
  for (const c of contacts) {
    if (!placed.has(c.id)) {
      const item = itemByKey.get(c.id)!;
      place(item, rootCursorX, 0);
      rootCursorX += NODE_WIDTH + H_GAP;
    }
  }

  const width = Math.max(NODE_WIDTH + PAD * 2, rootCursorX - H_GAP + PAD);
  const height = PAD * 2 + (maxDepth + 1) * NODE_HEIGHT + maxDepth * V_GAP;
  return { nodes, edges, width, height, orderedContacts, depthByContactId };
}
