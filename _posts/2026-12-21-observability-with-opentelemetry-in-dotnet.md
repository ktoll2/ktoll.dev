---
layout: post
title: Observability With OpenTelemetry in .NET
date: 2026-12-21
published: true
author: Kirk Tolleshaug
categories:
  - engineering-practices
tags:
  - opentelemetry
  - observability
  - dotnet
  - tracing
  - metrics
description: OpenTelemetry gives .NET services a vendor-neutral way to emit traces, metrics, and logs. Here is what it is, how it fits the platform, and how to use it well.
social_description: Instrument once with a standard, choose your backend later. OpenTelemetry turns observability from a vendor decision into an engineering habit.
social_image: /assets/blog/observability-with-opentelemetry-in-dotnet/social-preview.png
social_image_alt: Observability With OpenTelemetry in .NET, a blog post by Kirk Tolleshaug.
---

Once a team accepts that a system needs to be observable, the next question is how to get the signals out of it. For a long time the answer was tied to a product. You picked a monitoring vendor, installed its agent or library, and instrumented your code in that vendor's way. The instrumentation and the destination became entangled, so changing tools meant changing code, and changing code across many services never made the priority list.

[OpenTelemetry](https://opentelemetry.io/) separates those two concerns. It is an open standard, with libraries for most languages, that defines how to produce traces, metrics, and logs and how to send them to a backend. You instrument the application once, using a common vocabulary, and point the output wherever you like. The backend can change without touching the code that emits the data.

.NET developers have it easier than most, because much of the model was already present in the platform. Knowing how the pieces map onto what .NET provides makes OpenTelemetry much simpler to use well.

A companion C# example app was built and run on .NET SDK 11.0.100, and the full project can be found in the [opentelemetry-dotnet-sample](https://github.com/ktoll2/opentelemetry-dotnet-sample) repository. It includes a Makefile and a local Aspire Dashboard, so you can run it and see the traces, metrics, and logs yourself.

## What OpenTelemetry actually is

The name covers several things, so it helps to be precise. OpenTelemetry defines:

- **APIs and SDKs** that applications use to generate telemetry.
- **[OTLP](https://opentelemetry.io/docs/specs/otlp/)**, a wire protocol for shipping that telemetry to a receiver.
- **[Semantic conventions](https://opentelemetry.io/docs/specs/semconv/)**, agreed names and meanings for common attributes such as HTTP method, database system, and status code.
- **The [Collector](https://opentelemetry.io/docs/collector/)**, a standalone service that receives, processes, and forwards telemetry to one or more backends.

It does not store, query, or visualize anything. Those jobs belong to a backend, which might be an open source stack or a commercial platform. That separation is the whole point: the application talks to the standard, and the standard talks to whatever comes next.

The semantic conventions deserve more credit than they usually get. When every service names its attributes the same way, dashboards and queries work across services, and a trace that crosses a dozen components reads coherently. Consistent naming is much of what makes telemetry useful at scale.

## How it maps onto .NET

The .NET runtime already contains the primitives OpenTelemetry uses. [Distributed tracing in .NET](https://learn.microsoft.com/en-us/dotnet/core/diagnostics/distributed-tracing) is built on `System.Diagnostics.Activity`, and the `ActivitySource` class is how code creates spans. What OpenTelemetry calls a span, .NET calls an activity. [Metrics](https://learn.microsoft.com/en-us/dotnet/core/diagnostics/metrics) are built on `System.Diagnostics.Metrics`, with `Meter` and instruments such as counters and histograms. Logging goes through the familiar `ILogger`, and OpenTelemetry can attach to it and include trace context in each record.

This design has a useful consequence. Libraries and frameworks can emit telemetry using built-in types without taking a dependency on any particular vendor or even on OpenTelemetry itself. ASP.NET Core, `HttpClient`, and many other parts of the platform already produce activities and metrics. The OpenTelemetry SDK listens for them and exports them. Turning it on often means adding a few lines of configuration and instantly seeing traces for incoming requests, outgoing HTTP calls, and database commands.

The setup needs a handful of NuGet packages (the [OpenTelemetry .NET documentation](https://opentelemetry.io/docs/languages/dotnet/) covers the full list): the hosting extensions, the OTLP exporter, and one instrumentation package per layer you want covered.

```bash
dotnet add package OpenTelemetry.Extensions.Hosting
dotnet add package OpenTelemetry.Exporter.OpenTelemetryProtocol
dotnet add package OpenTelemetry.Instrumentation.AspNetCore
dotnet add package OpenTelemetry.Instrumentation.Http
dotnet add package OpenTelemetry.Instrumentation.SqlClient
dotnet add package OpenTelemetry.Instrumentation.Runtime
```

```csharp
builder.Services.AddOpenTelemetry()
    .ConfigureResource(resource => resource
        .AddService("orders-api", serviceVersion: "1.4.2"))
    .WithTracing(tracing => tracing
        .AddAspNetCoreInstrumentation()
        .AddHttpClientInstrumentation()
        .AddSqlClientInstrumentation()
        .AddSource("Orders.Domain")
        .AddOtlpExporter())
    .WithMetrics(metrics => metrics
        .AddAspNetCoreInstrumentation()
        .AddRuntimeInstrumentation()
        .AddMeter("Orders.Domain")
        .AddOtlpExporter())
    .WithLogging(logging => logging
        .AddOtlpExporter());
```

That configuration does the following:

- **Names and versions the service** with `ConfigureResource`.
- **Instruments incoming requests** with `AddAspNetCoreInstrumentation`.
- **Instruments outgoing calls** with `AddHttpClientInstrumentation`.
- **Instruments SQL commands** with `AddSqlClientInstrumentation`.
- **Adds runtime metrics**, such as garbage collection and thread pool activity, with `AddRuntimeInstrumentation`.
- **Registers the application's own telemetry** with `AddSource` for traces and `AddMeter` for metrics.
- **Exports all three signals over OTLP** with `AddOtlpExporter`, once for traces, once for metrics, and once inside `WithLogging` for logs.

The service name matters more than it looks. It is how the backend groups data, so choose stable, meaningful names and keep them consistent across environments. The version is what lets you tie a regression to a deployment. In a real service it should come from the build rather than a literal.

The setup is in [`Program.cs`](https://github.com/ktoll2/opentelemetry-dotnet-sample/blob/HEAD/src/OrdersApi/Program.cs) in the sample project.

## Automatic instrumentation is a start

The instrumentation libraries give you the outer layer for free. You can see how long a request took, which outgoing calls it made, and how long each database command ran. That is enough to answer many of the first questions in an investigation, and it costs almost nothing.

What it cannot see is the meaning of your business logic. A trace that shows a request spending four hundred milliseconds inside your own service, with no further breakdown, tells you where to look but not what happened. Adding your own spans around the meaningful units of work fills that in. Processing a batch, calling a pricing rule engine, validating an order, and running a background job iteration are all worth naming.

```csharp
public sealed class OrderHandler
{
    // The name must match the one passed to AddSource("Orders.Domain") in the setup.
    private static readonly ActivitySource ActivitySource = new ActivitySource("Orders.Domain");

    private readonly IOrderService _orderService;

    public OrderHandler(IOrderService orderService)
    {
        _orderService = orderService;
    }

    public async Task<OrderResult> PlaceOrderAsync(PlaceOrderRequest request, CancellationToken cancellationToken)
    {
        using Activity? activity = ActivitySource.StartActivity("PlaceOrder");
        activity?.SetTag("order.item_count", request.Items.Count);
        activity?.SetTag("account.id", request.AccountId);

        try
        {
            return await _orderService.PlaceAsync(request, cancellationToken);
        }
        catch (Exception ex)
        {
            activity?.AddException(ex);
            activity?.SetStatus(ActivityStatusCode.Error, ex.Message);
            throw;
        }
    }
}
```

The null-conditional operators are deliberate. When nothing is listening, `StartActivity` returns null, and the instrumentation costs almost nothing. That property is what makes it reasonable to instrument liberally in a hot path.

On failure the span records two things: the status, which marks the span as failed, and the exception, which attaches the type, message, and stack trace as an event. Without the second, the backend shows a red span with little to explain it. `Activity.AddException` is available from .NET 9, or on older runtimes through version 9 or later of the `System.Diagnostics.DiagnosticSource` package. If you can use neither, add an `ActivityEvent` with the same details yourself.

Mind what goes into tags, too. `account.id` should be an opaque identifier, never a name or an email address. The habits section at the end returns to this.

The handler, with the span and the exception recording, is [`OrderHandler.cs`](https://github.com/ktoll2/opentelemetry-dotnet-sample/blob/HEAD/src/OrdersApi/Orders/OrderHandler.cs) in the sample project. Sending a failing order shows the error status and the `exception` event on the `PlaceOrder` span in the dashboard.

## Custom metrics for the things you care about

Traces answer questions about individual requests. Metrics answer questions about behavior over time: how many orders came in this hour, how large the typical one is, whether the backlog is growing. The built-in request and runtime metrics cover only the generic part. The numbers that describe your system, such as orders placed, payments declined, and queue lag, are specific to it, so you define them yourself.

There are three kinds of instrument, and each answers a different question:

| Instrument | Question it answers | Example |
| --- | --- | --- |
| Counter | How many times did this happen? | Orders placed |
| Histogram | How big, or how long, was each one? | Order value |
| Gauge | What is the value right now? | Orders waiting in a queue |

Every recording can also carry attributes, which are key and value labels attached to that measurement. They let you ask the same question about a slice of the data instead of the total. If each order is recorded with a `channel` attribute, set to `web` or `mobile`, you can chart orders for all channels combined, or for one channel, or compare the two. The backend keeps a separate series for each distinct value, which is why the set of values needs to stay small. The cost of getting that wrong is covered after the example.

The class below defines one of each instrument and records `channel` on the counter and the histogram. It holds all the order metrics in one place, and should be registered once as a singleton in dependency injection.

```csharp
public sealed class OrderMetrics
{
    // The name must match the one passed to AddMeter("Orders.Domain") in the setup.
    private static readonly Meter Meter = new Meter("Orders.Domain");

    // Counter: only ever goes up. The backend turns it into "orders per minute".
    private static readonly Counter<long> OrdersPlaced = Meter.CreateCounter<long>(
        "orders.placed", unit: "{order}", description: "Orders accepted by the service.");

    // Histogram: records every value, so the backend can compute averages and percentiles.
    private static readonly Histogram<double> OrderValue = Meter.CreateHistogram<double>(
        "orders.value", unit: "USD", description: "Total value of each accepted order.");

    public OrderMetrics(ConcurrentQueue<PlaceOrderRequest> queue)
    {
        // Gauge: nothing is recorded as orders arrive. The meter calls this
        // callback whenever the backend collects, and reports whatever it returns.
        Meter.CreateObservableGauge(
            "orders.queue.depth",
            () => queue.Count,
            unit: "{order}",
            description: "Orders waiting to be processed.");
    }

    public void RecordOrder(OrderResult result)
    {
        // The attribute that lets the backend split both metrics by channel.
        KeyValuePair<string, object?> channel = new KeyValuePair<string, object?>("channel", result.Channel);
        OrdersPlaced.Add(1, channel);
        OrderValue.Record((double)result.Total, channel);
    }
}
```

Calling it is one line at the point where an order succeeds. In the `OrderHandler` above, that means injecting `OrderMetrics` as `_orderMetrics` and calling it inside `PlaceOrderAsync` once the order is saved:

```csharp
OrderResult result = await _orderService.PlaceAsync(request, cancellationToken);
_orderMetrics.RecordOrder(result);
```

Suppose three orders arrive: two through the web channel for 40 and 60 dollars, and one through mobile for 20. The backend now holds:

- `orders.placed{channel="web"}` = 2 and `orders.placed{channel="mobile"}` = 1. Charted as a rate, this is order volume per channel.
- `orders.value{channel="web"}` with a count of 2 and a sum of 100, and `orders.value{channel="mobile"}` with a count of 1 and a sum of 20. From these the backend can show average order value and percentiles such as the 95th.
- `orders.queue.depth` = whatever the queue held at the last collection, say 7. It is a snapshot, not a total.

The unit and description are optional, but they travel with the metric and spare whoever builds the dashboard from guessing what a value means. Notice also that the gauge has no channel. The queue is one shared pile, so there is nothing to split, and an attribute is only worth adding where the question needs it.

Attribute choice is where most metric trouble starts. Every distinct combination of attribute values creates a separate time series, and a value with unbounded possibilities, such as a user identifier or an order number, can multiply series until the backend struggles or the bill spikes. Keep metric attributes to small, bounded sets like channel, status, or region, and put high-cardinality detail in traces and logs where it belongs.

The counter, histogram, and gauge are in [`OrderMetrics.cs`](https://github.com/ktoll2/opentelemetry-dotnet-sample/blob/HEAD/src/OrdersApi/Orders/OrderMetrics.cs) in the sample project. Run `make send` and the `orders.*` metrics appear in the dashboard, with the `channel` filter and percentile graph.

Two short sections show what the backend stores for the other two instruments, since the histogram and the gauge are the harder ones to picture.

### What a histogram actually stores

The histogram is the least obvious of the three, because it does not keep the values you record. It keeps counts in ranges, called buckets, plus a running total count and sum. Each recorded value increments the count of the one bucket whose range contains it.

Take a busier hour with five orders worth 20, 40, 60, 130, and 900 dollars. With bucket boundaries at 10, 25, 50, 75, 100, 250, 500, 750, and 1000 (the SDK's default boundaries, trimmed to fit the example), the histogram holds this:

```text
range ($)     orders
0 - 10        0
10 - 25       1   ██        ($20)
25 - 50       1   ██        ($40)
50 - 75       1   ██        ($60)
75 - 100      0
100 - 250     1   ██        ($130)
250 - 500     0
500 - 750     0
750 - 1000    1   ██        ($900)
over 1000     0

count = 5, sum = 1150
```

Those few numbers are enough to answer the questions you care about. The average is the sum divided by the count, which is 230. The median falls in the 50 to 75 bucket, so the backend reports a value near 60. The two numbers disagree because one large order drags the average up, and that gap is the reason to record a histogram instead of only a running total.

Two consequences follow. Percentiles are estimates: the backend knows the 95th percentile is inside a bucket, not its exact value, so boundaries that fit your data give sharper answers. If the defaults do not suit a metric, you can set custom boundaries for it with a view in the SDK. And because only counts are kept, memory stays constant no matter how many orders arrive, which is why a histogram is safe to record on every request.

### What a gauge stores instead

A gauge has no buckets. It stores one number per collection, the value the callback returned at that moment. Suppose the backend collects every 15 seconds while orders arrive faster than they are processed for a while:

```text
collected   orders waiting
12:00:00    ███                 3
12:00:15    █████████           9
12:00:30    ██████████████      14
12:00:45    ██████              6
```

Each row is one reading, and the chart a backend draws is just these readings joined together. Nothing between the readings is seen. If the queue spiked to 40 at 12:00:20 and drained by 12:00:30, no row would show it. That is the trade for a gauge: it is cheap and needs no code in the hot path, and it tells you where you were at each sample, not what happened in between. For counts of events, use a counter. For the spread of values, use a histogram.

## Connecting logs to traces

The real payoff of having all three signals appears when they connect. When a log record carries the identifier of the trace and span it occurred in, an operator can jump from a metric that looks wrong, to a trace showing a slow request, to the specific log lines produced while it ran. Each signal narrows the question that the previous one raised.

OpenTelemetry's logging integration adds trace context to log records automatically, as long as logging is configured through the same pipeline. That is the `WithLogging` call in the setup above. After that, ordinary `ILogger` code needs no changes:

```csharp
_logger.LogInformation(
    "Order accepted for account {AccountId} with {ItemCount} items",
    request.AccountId, request.Items.Count);
```

When this runs inside the `PlaceOrder` activity, the exported record carries that activity's trace and span identifiers, and the structured placeholders become queryable attributes rather than text to parse. The trace identifier is only present when an activity is current, so logs written outside any span, such as at startup, will not have one.

In the sample project, this log line is in [`OrderHandler.cs`](https://github.com/ktoll2/opentelemetry-dotnet-sample/blob/HEAD/src/OrdersApi/Orders/OrderHandler.cs), and the dashboard links each log entry to its trace.

It is worth confirming that correlation actually works in your setup, because it is easy to assume and easy to lose. A quick check is to find a trace in the backend and confirm that its logs appear with it.

Trace context also has to travel between services. The [W3C Trace Context](https://www.w3.org/TR/trace-context/) standard defines HTTP headers that carry it, and the .NET instrumentation propagates them on outgoing calls and reads them on incoming ones. The same care is needed at boundaries the automatic instrumentation does not cover. A message placed on a queue should carry the context in its properties, and the consumer should continue the trace from it, or the trace breaks in half at exactly the asynchronous boundary where you most want continuity.

## Sampling and cost

Telemetry is not free, and tracing every request in a busy system can produce more data than anyone can afford to store. Sampling is the answer, and choosing a policy is a design decision worth making on purpose.

Head sampling decides at the start of a trace whether to keep it, typically by keeping a fixed percentage. It is simple and cheap, and it treats all traces alike, which means rare errors may be dropped along with the ordinary traffic. Tail sampling decides after a trace completes, so it can keep every trace that contains an error or exceeded a latency threshold and discard most of the uneventful ones. That gives much better value but requires something that can see whole traces, which usually means running a Collector.

In the SDK, head sampling is a single line on the tracing builder. Wrapping the ratio sampler in a parent-based one makes a service follow the decision already made upstream, so a trace is kept or dropped as a whole rather than losing spans in the middle.

```csharp
.WithTracing(tracing => tracing
    .SetSampler(new ParentBasedSampler(new TraceIdRatioBasedSampler(0.10)))
    // ...instrumentation and exporters as before
)
```

Tail sampling lives in the Collector, using its `tail_sampling` processor. This policy keeps every trace with an error, every trace slower than a second, and ten percent of the rest:

```yaml
processors:
  tail_sampling:
    decision_wait: 10s
    policies:
      - name: errors
        type: status_code
        status_code: { status_codes: [ERROR] }
      - name: slow
        type: latency
        latency: { threshold_ms: 1000 }
      - name: baseline
        type: probabilistic
        probabilistic: { sampling_percentage: 10 }
```

Three caveats apply. The Collector buffers spans for `decision_wait` before deciding, so memory use grows with traffic. Every span of a trace has to reach the same Collector instance, so a multi-instance deployment needs routing by trace identifier in front of it. And if you rely on tail sampling, do not also head-sample in the services, since a trace dropped at the source never reaches the processor.

A reasonable starting position is to keep a modest percentage of normal traffic and all of the interesting cases, and to revisit it as volume and cost become clear. Whichever approach is used, be aware of what is being discarded, because a sampled trace can never answer a question about a request that was dropped.

The Collector configuration is [`otel-collector-config.yaml`](https://github.com/ktoll2/opentelemetry-dotnet-sample/blob/HEAD/collector/otel-collector-config.yaml) in the sample project, behind an optional compose profile.

## Practical habits

A few habits make OpenTelemetry deployments smoother:

- **Run a [Collector](https://opentelemetry.io/docs/collector/) when you can.** Put it between your services and the backend that stores your telemetry. The services send to the Collector, and it forwards to the backend. That decouples the two, allows batching, retries, and filtering in one place, and lets the destination change without redeploying services.
- **Set resource attributes consistently.** Service name, version, and environment are how you filter and compare, so use the same values everywhere.
- **Keep secrets and personal data out of telemetry.** Never put them into span attributes or log fields, remembering that telemetry is often widely accessible and retained.
- **Review the telemetry itself.** A span that nobody can interpret, or an attribute nobody uses, is noise, and noise has a cost.

## Standardize the emission, keep the choices open

The strongest argument for OpenTelemetry is not any single feature. It turns observability from a vendor commitment into an engineering practice. The application describes what it is doing in a common language, and the choice of where to store and view that description stays open. That flexibility is worth a great deal over the life of a system, since tools, prices, and needs all change.

In .NET the platform already speaks the model, and the automatic instrumentation covers the generic layers. Start with that, then add spans around the important units of work and metrics for the numbers you would want at three in the morning, and make sure logs and traces are connected. The result is a system that can explain itself, which is what observability was always supposed to deliver.

## Sources

- [opentelemetry-dotnet-sample](https://github.com/ktoll2/opentelemetry-dotnet-sample): the runnable sample for this post, built and run on .NET SDK 11.0.100
- [OpenTelemetry documentation for .NET](https://opentelemetry.io/docs/languages/dotnet/): packages and setup
- [OpenTelemetry sampling concepts](https://opentelemetry.io/docs/concepts/sampling/): head and tail sampling
- [OTLP specification](https://opentelemetry.io/docs/specs/otlp/) and [semantic conventions](https://opentelemetry.io/docs/specs/semconv/)
- [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) and its [tail sampling processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/processor/tailsamplingprocessor): the policy fields used above
- [Customizing the OpenTelemetry .NET SDK](https://github.com/open-telemetry/opentelemetry-dotnet/blob/main/docs/metrics/customizing-the-sdk/README.md): default histogram bucket boundaries and views
- [Distributed tracing in .NET](https://learn.microsoft.com/en-us/dotnet/core/diagnostics/distributed-tracing), [metrics in .NET](https://learn.microsoft.com/en-us/dotnet/core/diagnostics/metrics), and [`Activity.AddException`](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.activity.addexception)
- [W3C Trace Context](https://www.w3.org/TR/trace-context/)
- [Aspire Dashboard, standalone mode](https://learn.microsoft.com/en-us/dotnet/aspire/fundamentals/dashboard/standalone): the local telemetry viewer used in the sample
