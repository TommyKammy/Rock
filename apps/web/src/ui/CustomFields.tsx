import type { ReactNode } from 'react';
import { Field, inputClass } from '@/ui/kit';
import { NobitaTextInput } from '@/ui/NobitaField';

export type CustomDef = {
  id: string; object_type: 'deal' | 'account' | 'contact' | 'lead'; key: string; label: string;
  type: 'text' | 'textarea' | 'number' | 'integer' | 'date' | 'boolean' | 'select';
  options: string[]; required: boolean; active: boolean; sort: number; revision: number;
};

const shown = (defs: CustomDef[]) => defs.filter((d) => d.active).sort((a, b) => a.sort - b.sort || a.key.localeCompare(b.key));
const defaultValue = (def: CustomDef, current?: Record<string, unknown>): string => {
  const v = current?.[def.key];
  if (v === undefined || v === null) return '';
  if (def.type === 'boolean') return v ? 'true' : 'false';
  return String(v);
};

/** Renders active custom fields as normal form inputs named custom:<key>. */
export function CustomFields({ defs, current, disabled = false }: { defs: CustomDef[] | null | undefined; current?: Record<string, unknown>; disabled?: boolean }): ReactNode {
  const active = shown(defs ?? []);
  if (!active.length) return null;
  return (
    <>
      <div className="col-span-2 mt-1 flex items-center gap-2 border-t border-fu-line pt-3 text-xs font-medium text-fu-muted">カスタム項目</div>
      {active.map((def) => {
        const value = defaultValue(def, current);
        const label = `${def.label}${def.required ? '（必須）' : ''}`;
        if (def.type === 'boolean') {
          return <Field key={def.key} label={label}>{(p) => <select {...p} name={`custom:${def.key}`} defaultValue={value} disabled={disabled} className={inputClass}><option value="">未設定</option><option value="true">はい</option><option value="false">いいえ</option></select>}</Field>;
        }
        if (def.type === 'select') {
          return <Field key={def.key} label={label}>{(p) => <select {...p} name={`custom:${def.key}`} defaultValue={value} disabled={disabled} className={inputClass}><option value="">未設定</option>{value !== '' && !def.options.includes(value) && <option value={value}>{value}（現在の値・選択肢外）</option>}{def.options.map((o) => <option key={o} value={o}>{o}</option>)}</select>}</Field>;
        }
        if (def.type === 'textarea') {
          return <div key={def.key} className="col-span-2"><Field label={label}>{(p) => <NobitaTextInput {...p} name={`custom:${def.key}`} maxLength={5000} defaultValue={value} disabled={disabled} placeholder={`${def.label}を入力`} minHeight="76px" />}</Field></div>;
        }
        const htmlType = def.type === 'date' ? 'date' : def.type === 'number' || def.type === 'integer' ? 'number' : 'text';
        return <Field key={def.key} label={label}>{(p) => <input {...p} name={`custom:${def.key}`} type={htmlType} step={def.type === 'integer' ? 1 : def.type === 'number' ? 'any' : undefined} maxLength={def.type === 'text' ? 500 : undefined} defaultValue={value} disabled={disabled} className={inputClass} />}</Field>;
      })}
    </>
  );
}

/** Builds the custom payload from form data. Returns undefined when no active definitions exist. */
export function customFromForm(defs: CustomDef[] | null | undefined, form: FormData): Record<string, unknown> | undefined {
  const active = shown(defs ?? []);
  if (!active.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const def of active) {
    const raw = String(form.get(`custom:${def.key}`) ?? '').trim();
    if (def.type === 'boolean') out[def.key] = raw === '' ? null : raw === 'true';
    else if (def.type === 'number' || def.type === 'integer') out[def.key] = raw === '' ? null : Number(raw);
    else out[def.key] = raw;
  }
  return out;
}
