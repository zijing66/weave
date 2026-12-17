import { Badge } from '@/components/ui/badge';
import type { AssetAgent } from '@/lib/api';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { visualOf } from '@/lib/harness-visuals';
import { cn } from '@/lib/utils';

/**
 * Which runtime a card refers to (an asset's copy, a project's integrated
 * harnesses — the project card shows one tag per harness), shown wherever both
 * agents are possible.
 *
 * Colour comes from the styleToken visual table (claude = orange, codex = cyan,
 * unknown = neutral) so one hue means one agent everywhere; the label is the raw
 * harness id. A row with no agent renders nothing — the surface is a server fact,
 * the client does not guess one.
 */
export function AgentBadge({ agent, className }: { agent?: AssetAgent; className?: string }) {
  const catalog = useHarnessCatalog();
  if (!agent) return null;
  const visual = visualOf(catalog.get(agent)?.styleToken);
  return (
    <Badge className={cn('shrink-0', visual.badge, className)}>{agent}</Badge>
  );
}
