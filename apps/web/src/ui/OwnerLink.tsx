import type { MouseEvent } from 'react';
import { Avatar } from '@/ui/kit';
import { cn } from '@/lib/utils';

/**
 * A sales owner's name rendered as a real button. It stops row-click propagation so clicking the owner opens the
 * member profile drawer rather than the surrounding deal row. Reuse this from Board/DealDrawer when adding owner
 * profiles there later.
 */
export function OwnerLink({ ownerId, ownerName, onOpen, className, avatarSize = 28 }: {
  ownerId: string; ownerName: string; onOpen: (ownerId: string, ownerName: string) => void; className?: string; avatarSize?: number;
}) {
  const click = (e: MouseEvent<HTMLButtonElement>) => { e.stopPropagation(); onOpen(ownerId, ownerName); };
  return (
    <button type="button" data-owner-link={ownerId} aria-label={ownerName + 'の担当者詳細を開く'} onClick={click}
      className={cn('group inline-flex items-center gap-2 rounded-fu-sm text-left font-normal text-fu-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fu-accent', className)}>
      <Avatar id={ownerId} name={ownerName} size={avatarSize} />
      <span className="underline-offset-4 decoration-fu-line-strong group-hover:underline group-hover:decoration-fu-ink">{ownerName}</span>
    </button>
  );
}
