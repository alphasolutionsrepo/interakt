'use client';

import { format } from 'date-fns';
import {
  FileText,
  RefreshCw,
  Search,
  ChevronRight,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import type { PromptTemplateStep, PromptTemplate } from '../_lib/api-client';
import { usePromptTemplates } from '../_lib/hooks/usePromptTemplates';
import { STATUS_CONFIG, STEP_GROUPS, STEP_LABELS } from '../_lib/template-display';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { PageHeader } from '@/shared/ui/custom/PageHeader';
import { PageHeaderSkeleton, TableSkeleton } from '@/shared/ui/custom/skeletons';

// ============================================================================
// TEMPLATE ROW
// ============================================================================

function TemplateRow({ template, onClick }: { template: PromptTemplate; onClick: () => void }) {
  const status = STATUS_CONFIG[template.status] ?? STATUS_CONFIG.active;
  const StatusIcon = status.icon;

  return (
    <button
      onClick={onClick}
      className="flex items-center gap-4 w-full rounded-lg border border-border/60 bg-card px-4 py-3 text-left transition-all hover:shadow-sm hover:border-border"
    >
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium truncate">
            {template.label ?? `v${template.version}`}
          </span>
          <Badge variant="outline" className="text-xs shrink-0">
            v{template.version}
          </Badge>
          {template.isSystemDefault && (
            <Badge className="text-xs bg-blue-500/10 text-blue-600 border-blue-200 dark:border-blue-800 shrink-0">
              System Default
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-3 mt-1 text-xs text-muted-foreground">
          <span className={`flex items-center gap-1 ${status.color}`}>
            <StatusIcon className="size-3" />
            {status.label}
          </span>
          <span>{template.metadata?.variables?.length ?? 0} variables</span>
          <span>{template.metadata?.sections?.length ?? 0} editable sections</span>
          <span>Created {format(new Date(template.createdAt), 'MMM d, yyyy')}</span>
        </div>
      </div>
      <ChevronRight className="size-4 text-muted-foreground shrink-0" />
    </button>
  );
}

// ============================================================================
// STEP GROUP
// ============================================================================

function StepGroup({
  step,
  templates,
  onTemplateClick,
}: {
  step: PromptTemplateStep;
  templates: PromptTemplate[];
  onTemplateClick: (id: string) => void;
}) {
  const config = STEP_LABELS[step];

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <h3 className="text-sm font-semibold">{config.label}</h3>
        <span className="text-xs text-muted-foreground">{config.description}</span>
        <span className="text-xs text-muted-foreground ml-auto">{templates.length} version{templates.length !== 1 ? 's' : ''}</span>
      </div>
      <div className="space-y-2">
        {templates.map((t) => (
          <TemplateRow
            key={t.id}
            template={t}
            onClick={() => onTemplateClick(t.id)}
          />
        ))}
      </div>
    </div>
  );
}

// ============================================================================
// MAIN PAGE
// ============================================================================

export default function PromptTemplatesPage() {
  const router = useRouter();
  const [stepFilter, setStepFilter] = useState<string>('all');
  const [search, setSearch] = useState('');

  const { templates, isLoading, isRefetching, refetch } = usePromptTemplates(
    stepFilter !== 'all' ? { step: stepFilter as PromptTemplateStep } : undefined,
  );

  // Group templates by step
  const grouped = templates.reduce<Record<string, PromptTemplate[]>>((acc, t) => {
    (acc[t.step] ??= []).push(t);
    return acc;
  }, {});

  // Filter by search
  const filteredSteps = Object.entries(grouped)
    .filter(([step, tpls]) => {
      if (!search) return true;
      const lower = search.toLowerCase();
      const config = STEP_LABELS[step as PromptTemplateStep];
      return (
        config?.label.toLowerCase().includes(lower) ||
        tpls.some(
          (t) =>
            t.label?.toLowerCase().includes(lower) ||
            t.content.toLowerCase().includes(lower),
        )
      );
    });

  // Under a heading for where the step is used, in the order of the groups
  const groups = STEP_GROUPS
    .map(({ title, steps }) => ({
      title,
      steps: steps.flatMap((step) => {
        const found = filteredSteps.find(([name]) => name === step);
        return found ? [found] : [];
      }),
    }))
    .filter(({ steps }) => steps.length > 0);

  // Loading state
  if (isLoading) {
    return (
      <div className="p-6 space-y-6">
        <PageHeaderSkeleton />
        <TableSkeleton rows={5} />
      </div>
    );
  }

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        variant="hero"
        title="Prompt Templates"
        description="View and manage the AI prompts used across all pipeline steps. Each prompt is versioned — create new versions, compare, and rollback."
        icon={FileText}
        iconBg="bg-violet-500/10"
        iconColor="text-violet-500"
      />

      {/* Toolbar */}
      <div className="flex items-center gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
          <Input
            placeholder="Search templates..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>

        <Select value={stepFilter} onValueChange={setStepFilter}>
          <SelectTrigger className="w-[200px]">
            <SelectValue placeholder="All steps" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All steps</SelectItem>
            {Object.entries(STEP_LABELS).map(([step, config]) => (
              <SelectItem key={step} value={step}>
                {config.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Button
          variant="outline"
          size="icon"
          onClick={() => refetch()}
          disabled={isRefetching}
        >
          <RefreshCw className={`size-4 ${isRefetching ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {/* Content */}
      {filteredSteps.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <FileText className="size-12 text-muted-foreground/40 mb-4" />
          <p className="text-muted-foreground">
            {search ? 'No templates match your search.' : 'No prompt templates found. Restart the app to create the system defaults.'}
          </p>
        </div>
      ) : (
        <div className="space-y-10">
          {groups.map(({ title, steps }) => (
            <section key={title} className="space-y-5">
              <h2 className="text-base font-semibold border-b border-border/60 pb-2">{title}</h2>
              <div className="space-y-8">
                {steps.map(([step, tpls]) => (
                  <StepGroup
                    key={step}
                    step={step as PromptTemplateStep}
                    templates={tpls}
                    onTemplateClick={(id) => router.push(`/prompt-templates/${id}`)}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
