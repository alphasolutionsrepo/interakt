'use client';

import { Variable } from 'lucide-react';

import type { PromptVariable } from '../_lib/api-client';
import { SOURCE_COLORS } from '../_lib/template-display';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';



// ============================================================================
// VARIABLE LEGEND
// ============================================================================

export function VariableLegend({ variables }: { variables: PromptVariable[] }) {
  if (!variables.length) return null;

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base font-semibold flex items-center gap-2">
          <Variable className="size-4" />
          Variables ({variables.length})
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="space-y-3">
          {variables.map((v) => (
            <div key={v.name} className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <code className="text-xs font-mono bg-blue-500/10 text-blue-600 px-1.5 py-0.5 rounded break-all">
                  {`{{${v.name}}}`}
                </code>
                <Badge variant="outline" className={`text-[10px] ${SOURCE_COLORS[v.source] ?? ''}`}>
                  {v.source.replace(/_/g, ' ')}
                </Badge>
              </div>
              <p className="text-sm text-muted-foreground mt-1 break-words">{v.description}</p>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
