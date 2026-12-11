'use client';

import { BarChart3 } from 'lucide-react';
import { useState } from 'react';

import { RESULT_PERIOD_DAYS } from '@/features/prompt-templates/prompt-template.results.constants';

import type { PromptResults } from '../_lib/api-client';
import { usePromptResults } from '../_lib/hooks/usePromptTemplates';
import { ANALYTICS_UNAVAILABLE_MESSAGE, emptyMessage, hasAnyCalls, resultRows } from '../_lib/results-display';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

// ============================================================================
// RESULTS BY VERSION
// ============================================================================

/** The table: no data fetching, so it renders the same from the page and from a test */
export function ResultsTable({ results }: { results: PromptResults }) {
  const { rows, columns } = resultRows(results);

  if (!results.analyticsAvailable) {
    return <p className="text-sm text-muted-foreground py-4">{ANALYTICS_UNAVAILABLE_MESSAGE}</p>;
  }
  if (!hasAnyCalls(results)) {
    return <p className="text-sm text-muted-foreground py-4">{emptyMessage(results.days)}</p>;
  }

  return (
    <div className="space-y-2">
      <Table className="text-xs">
        <TableHeader>
          <TableRow className="[&>th]:h-auto [&>th]:py-2 [&>th]:whitespace-normal [&>th]:align-bottom">
            <TableHead>Version</TableHead>
            <TableHead className="text-right">Answers</TableHead>
            {columns.showTimeToFirstWords && <TableHead className="text-right">Time to first words</TableHead>}
            <TableHead className="text-right">Time to finish</TableHead>
            <TableHead className="text-right">Tokens read / written</TableHead>
            <TableHead className="text-right">Failed</TableHead>
            {columns.showTimedOut && <TableHead className="text-right">Ran out of time</TableHead>}
            {columns.showNoAnswer && <TableHead className="text-right">Could not answer</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.key}>
              <TableCell className="font-medium">
                {row.version}
                {row.isLive && <Badge variant="outline" className="ml-2 text-[10px]">Live</Badge>}
                {row.usedAsNote && <span className="ml-2 text-xs font-normal text-muted-foreground">{row.usedAsNote}</span>}
              </TableCell>
              <TableCell className="text-right">{row.calls}</TableCell>
              {columns.showTimeToFirstWords && (
                <TableCell className="text-right">
                  {row.timeToFirstWords}
                  {row.slowFirstWords && <div className="text-[10px] text-muted-foreground">{row.slowFirstWords}</div>}
                </TableCell>
              )}
              <TableCell className="text-right">{row.totalTime}</TableCell>
              <TableCell className="text-right whitespace-nowrap">{row.tokens}</TableCell>
              <TableCell className="text-right">{row.failed}</TableCell>
              {columns.showTimedOut && <TableCell className="text-right">{row.timedOut}</TableCell>}
              {columns.showNoAnswer && <TableCell className="text-right">{row.noAnswer}</TableCell>}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="text-xs text-muted-foreground">
        {results.includesTests
          ? 'Counts answers to visitors, plus admin test chats and the playground.'
          : 'Counts answers to visitors. Admin test chats and the playground are left out; switch on "Include admin tests" to add them.'}
        {' '}A prompt set on an experience is counted in its own row. Times are the middle value; answers a visitor left unfinished are not counted.
        {columns.showReusedNote && ' "Answers" are the summaries the model wrote; a summary shown again for the same search, or shared with an identical request, makes no model call and is not counted.'}
        {columns.showTimedOut && ' "Ran out of time" counts calls stopped by a time limit, query understanding\'s own or the whole chat turn\'s; they are not counted as failed.'}
      </p>
    </div>
  );
}

export function ResultsByVersion({ templateId, days, onDaysChange }: { templateId: string; days: number; onDaysChange: (days: number) => void }) {
  const [includeTests, setIncludeTests] = useState(false);
  const { results, isLoading, isError } = usePromptResults(templateId, days, includeTests);

  return (
    <Card>
      <CardHeader className="pb-3 flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base font-semibold flex items-center gap-2">
          <BarChart3 className="size-4" />
          Results by version
        </CardTitle>
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <Switch id="results-include-tests" checked={includeTests} onCheckedChange={setIncludeTests} />
            <Label htmlFor="results-include-tests" className="text-xs font-normal">Include admin tests</Label>
          </div>
          <Select value={String(days)} onValueChange={(v) => onDaysChange(Number(v))}>
            <SelectTrigger className="w-[150px] h-8 text-xs" aria-label="Period">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {RESULT_PERIOD_DAYS.map((d) => (
                <SelectItem key={d} value={String(d)}>Last {d} days</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent>
        {isLoading && <p className="text-sm text-muted-foreground py-4">Loading results...</p>}
        {isError && <p className="text-sm text-muted-foreground py-4">The results could not be loaded. Try again in a moment.</p>}
        {results && <ResultsTable results={results} />}
      </CardContent>
    </Card>
  );
}
