/**
 * Real-package check (no mocks) of the resource -> tracer provider -> exported span path.
 * @opentelemetry/resources and the trace SDK are versioned separately; the exporter reads
 * the service name from span.resource.attributes, so a resource built with the installed
 * resources package must still reach exported spans through the installed provider.
 */
import { describe, expect, it } from 'vitest';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

describe('telemetry resource', () => {
  it('carries service name, version and environment onto exported spans', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new NodeTracerProvider({
      resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: 'svc-under-test',
        [ATTR_SERVICE_VERSION]: '9.9.9',
        'deployment.environment': 'test',
      }),
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });

    provider.getTracer('t').startSpan('op').end();

    const [span] = exporter.getFinishedSpans();
    expect(span.resource.attributes['service.name']).toBe('svc-under-test');
    expect(span.resource.attributes['service.version']).toBe('9.9.9');
    expect(span.resource.attributes['deployment.environment']).toBe('test');
    await provider.shutdown();
  });
});
