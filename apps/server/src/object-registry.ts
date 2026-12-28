// Declarative registry of fixed-table standard CRM objects in Rock (Step 2c foundation).
// Keeps visibility, capabilities, and integration surfaces explicit without turning core tables into custom objects.
import type { AccessType } from './authz.ts';

export type VisibilityModel =
  | 'tenant_wide'
  | 'owner_hierarchy'
  | 'deal_shared'
  | 'owner_or_deal_shared'
  | 'owner_or_contract_shared';

export type StandardObjectKey =
  | 'deal'
  | 'account'
  | 'contact'
  | 'lead'
  | 'task'
  | 'quote'
  | 'product'
  | 'note_document'
  | 'contract'
  | 'installed_asset'
  | 'case';

export type StandardObjectSpec = {
  key: StandardObjectKey;
  table: string;
  label: string;
  accessType: AccessType;
  visibilityModel: VisibilityModel;
  capabilities: {
    activities: boolean;
    attachments: boolean;
    search: boolean;
    retention: boolean;
    export: boolean;
    handover: boolean;
  };
};

export const STANDARD_OBJECTS: Record<StandardObjectKey, StandardObjectSpec> = {
  deal: {
    key: 'deal', table: 'rock.deal', label: '商談', accessType: 'Deal', visibilityModel: 'deal_shared',
    capabilities: { activities: true, attachments: true, search: true, retention: true, export: true, handover: true },
  },
  account: {
    key: 'account', table: 'rock.account', label: '取引先', accessType: 'Account', visibilityModel: 'tenant_wide',
    capabilities: { activities: false, attachments: true, search: true, retention: true, export: true, handover: true },
  },
  contact: {
    key: 'contact', table: 'rock.contact', label: '担当者', accessType: 'Contact', visibilityModel: 'owner_hierarchy',
    capabilities: { activities: false, attachments: false, search: true, retention: true, export: true, handover: true },
  },
  lead: {
    key: 'lead', table: 'rock.lead', label: 'リード', accessType: 'Lead', visibilityModel: 'owner_hierarchy',
    capabilities: { activities: false, attachments: false, search: true, retention: true, export: true, handover: true },
  },
  task: {
    key: 'task', table: 'rock.task', label: 'タスク', accessType: 'Task', visibilityModel: 'owner_or_deal_shared',
    capabilities: { activities: false, attachments: false, search: false, retention: false, export: false, handover: true },
  },
  quote: {
    key: 'quote', table: 'rock.quote', label: '見積', accessType: 'Quote', visibilityModel: 'deal_shared',
    capabilities: { activities: false, attachments: false, search: false, retention: false, export: true, handover: false },
  },
  product: {
    key: 'product', table: 'rock.product', label: '製品', accessType: 'Product', visibilityModel: 'tenant_wide',
    capabilities: { activities: false, attachments: false, search: false, retention: false, export: false, handover: false },
  },
  note_document: {
    key: 'note_document', table: 'rock.note_document', label: '議事録・文書', accessType: 'NoteDocument', visibilityModel: 'owner_or_deal_shared',
    capabilities: { activities: false, attachments: false, search: false, retention: false, export: false, handover: false },
  },
  contract: {
    key: 'contract', table: 'rock.contract', label: '契約', accessType: 'Contract', visibilityModel: 'owner_or_deal_shared',
    capabilities: { activities: false, attachments: false, search: false, retention: false, export: true, handover: false },
  },
  installed_asset: {
    key: 'installed_asset', table: 'rock.installed_asset', label: '導入資産', accessType: 'InstalledAsset', visibilityModel: 'owner_or_contract_shared',
    capabilities: { activities: false, attachments: false, search: false, retention: false, export: true, handover: false },
  },
  case: {
    key: 'case', table: 'rock.case', label: 'ケース・クレーム', accessType: 'Case', visibilityModel: 'owner_or_contract_shared',
    capabilities: { activities: true, attachments: false, search: false, retention: false, export: true, handover: false },
  },
};

export function listStandardObjects(): StandardObjectSpec[] {
  return Object.values(STANDARD_OBJECTS);
}
