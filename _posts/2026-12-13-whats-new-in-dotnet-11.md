---
layout: post
title: What Backend Engineers Should Actually Care About in .NET 11
date: 2026-12-13
published: true
author: Kirk Tolleshaug
categories:
  - engineering-practices
tags:
  - dotnet
  - csharp
  - dotnet-11
  - upgrades
description: .NET 11 shipped in November 2026 with C# 15 union types, a runtime-level async model, and a long list of smaller improvements. Here is what matters for backend teams, and what can wait.
social_description: Union types, Runtime Async, async validation, and one upgrade deadline. A backend engineer's reading of .NET 11.
social_image: /assets/blog/whats-new-in-dotnet-11/social-preview.png
social_image_alt: What Backend Engineers Should Actually Care About in .NET 11, a blog post by Kirk Tolleshaug.
---

Every November there is a new .NET release and a wave of "everything that's new" posts. Most of them are feature catalogs, which is useful for reference and less useful for deciding anything. This one takes a narrower view. If you run backend services on .NET, which parts of .NET 11 change how you design code, which are free improvements you get by upgrading, and which should you leave alone for now?

The C# examples in this post were built and run on .NET SDK 11.0.100, and the full projects are in the [dotnet-11-samples](https://github.com/ktoll2/dotnet-11-samples) repository. Each sample has its own README and, where it helps, a Makefile, so you can reproduce the output shown here.

A few facts frame the answer. .NET 11 is a Standard Term Support (STS) release and .NET 10 is the Long Term Support (LTS) release, and both are supported until November 14, 2028. And .NET 8 and .NET 9 reached end of support on November 10, 2026, so if you are still on either of them, the upgrade conversation is no longer optional. It is just a question of which version you land on.

## C# 15 union types: the design-level change

The feature most worth your attention is union types. A union declares that a value is exactly one of a fixed set of types:

```csharp
public record Product(int Id, string Name);
public record ProductNotFound(int Id);
public record ProductForbidden(int Id);

public union ProductLookup(Product, ProductNotFound, ProductForbidden);
```

The compiler provides implicit conversions from each case type, and a `switch` expression over the union is checked for exhaustiveness. If you add a case later, every `switch` over the union that does not handle it gets a compiler warning (CS8509). It is a warning, not an error, so treat warnings as errors in your build if you want it enforced.

Handling it looks like any other `switch` expression, except the compiler knows the full set of cases:

```csharp
static ProductLookup LookUpProductById(int id)
{
    if (id == 1) return new Product(1, "Keyboard");
    if (id == 2) return new ProductForbidden(2);
    return new ProductNotFound(id);
}

static string ToUserMessage(ProductLookup lookup) => lookup switch
{
    Product p => $"Found {p.Name}",
    ProductNotFound n => $"No product {n.Id}",
    ProductForbidden f => $"Not allowed to see {f.Id}",
};

for (int id = 1; id <= 3; id++)
{
    Console.WriteLine(ToUserMessage(LookUpProductById(id)));
}
```

Output:

```text
Found Keyboard
Not allowed to see 2
No product 3
```

Look at the `return` statements in `LookUpProductById`. The method returns `ProductLookup`, but each `return` hands back an ordinary `Product`, `ProductForbidden` or `ProductNotFound`. The union's implicit conversions turn each one into a `ProductLookup`, so you never construct the union yourself. `ToUserMessage` then takes the `ProductLookup` and the `switch` unpacks whichever case is inside.

Delete the `ProductForbidden` line from the `switch` and the build still succeeds, but you get this:

```text
warning CS8509: The switch expression does not handle all possible values of its input type
(it is not exhaustive). For example, the pattern 'ProductForbidden' is not covered.
```

That is a real shift for backend code. Today, a method that can return "a product, or not found, or access denied" is modeled with a nullable return, a result class with a status field, an exception, or a hand-rolled class hierarchy. Each of those leaks. Nullable hides the reason. Exceptions turn expected outcomes into control flow. Ordinary hierarchies cannot guarantee that you handled every subtype, although C# 15 `closed` hierarchies can, as covered below. Unions let the type signature state the possible outcomes and make the compiler enforce that callers account for them.

Here is what each of the older approaches lets through. The lookup returns a nullable, throws, or returns a result with a status field:

```csharp
static Product? LookUpWithNullable(int id) { /* ... */ }
static Product LookUpWithExceptions(int id) { /* throws ProductNotFoundException or ProductForbiddenException */ }
static ProductResult LookUpWithStatus(int id) { /* ProductResult has a Status and a Product? */ }
```

And here are the callers:

```csharp
Product? maybe = LookUpWithNullable(2);
Console.WriteLine(maybe.Name);                // CS8602 warning: possibly null. Why was it null? Not found, or forbidden?

Console.WriteLine(LookUpWithExceptions(2).Name); // compiles silently. Nothing in the signature says it can throw.

ProductResult result = LookUpWithStatus(1);
Console.WriteLine(result.Product.Name);       // CS8602 warning. The Status was never checked.
```

In each case the compiler lets a caller ignore an outcome. The nullable version cannot say which failure happened, the exception version does not appear in the signature at all, and the status version relies on callers remembering to read `Status` before touching `Product`. With `ProductLookup` as the return type, the caller has to pattern match to get at a `Product`, and a `switch` that leaves out a case produces the CS8509 warning shown above. An `is Product` check on its own still lets you skip the other cases, so prefer the `switch`.

Treat this as a modeling tool, not a mandate. The payoff is highest at boundaries where the set of outcomes is genuinely closed and callers must react to each one. It is not a reason to rewrite working code.

The union examples in this section, along with the JSON behavior, are in the [`unions`](https://github.com/ktoll2/dotnet-11-samples/tree/HEAD/unions) sample. The comparison with the older approaches, including the compiler warnings, is in [`older-approaches`](https://github.com/ktoll2/dotnet-11-samples/tree/HEAD/older-approaches).

## Unions across the wire

Unions are also wired into the web stack. System.Text.Json and ASP.NET Core support them, so a union can appear in a Minimal API JSON body (I tested Minimal APIs, not MVC), and generated OpenAPI documents describe it with `anyOf`. Serializing a `ProductLookup` that holds a `Product` produces the case value itself, with no wrapper or type tag: `{"Id":1,"Name":"Keyboard"}` from `JsonSerializer`, or `{"id":1,"name":"Keyboard"}` from an ASP.NET Core endpoint, which uses camelCase. The limit is that this applies to JSON bodies only, not to route, query, header, or form binding.

That "no wrapper" behavior has a consequence for APIs. If an endpoint returns a `ProductLookup` directly, the response is always `200` with whichever case was inside. A client cannot tell "not found" from "forbidden", because both are `{"id":2}`. Map each case to its own status code instead:

```csharp
app.MapGet("/products/{id:int}", (int id) => LookUpProductById(id) switch
{
    Product product => Results.Ok(product),
    ProductNotFound notFound => Results.NotFound(notFound),
    ProductForbidden forbidden => Results.Json(forbidden, statusCode: StatusCodes.Status403Forbidden),
})
.Produces<Product>(StatusCodes.Status200OK)
.Produces<ProductNotFound>(StatusCodes.Status404NotFound)
.Produces<ProductForbidden>(StatusCodes.Status403Forbidden);
```

Returning `IResult` hides the types from OpenAPI, which is why the `Produces` calls are there. Without them the document has no response schema for the endpoint. With them it lists `200`, `403` and `404`.

Reading JSON back into a union is where it gets less automatic. System.Text.Json picks the case from the JSON token type. That works when the cases look different on the wire. With plain `JsonSerializer` defaults, a `union Identifier(int, string, Product)` reads `42` as the `int`, `"abc"` as the `string`, and an object as the `Product`. It fails when more than one case is an object, which is exactly the `ProductLookup` shape above. Deserializing `{"Id":1,"Name":"Keyboard"}` into it throws:

```text
JsonException: JSON value type 'Object' is ambiguous for union type 'ProductLookup'
because multiple case types can use this value type. Specify a custom type classifier
to support deserialization.
```

### The string gotcha

There is a second way to hit that error, and it is easier to miss. Take the `Identifier` union above. With plain `JsonSerializer` defaults it reads `"abc"` as the `string` case. Post `"abc"` to a Minimal API endpoint that takes an `Identifier` and you get a `400`, with the same "ambiguous" message about the value type `'String'`.

The cause is the defaults. ASP.NET Core uses the web defaults for System.Text.Json (`JsonSerializerDefaults.Web`), and those allow numbers to be read from JSON strings. So a JSON string can be the `int` case (`"42"`) or the `string` case, and the serializer cannot choose. I confirmed the fix in System.Text.Json: setting `NumberHandling` to `JsonNumberHandling.Strict` on top of the web defaults makes `"abc"` read correctly. I did not try that setting inside an endpoint. The OpenAPI document shows the same overlap, because the `int` case is described as an integer or a string matching a number pattern.

### Telling the serializer how to choose

The error message points at the fix: a custom type classifier. A classifier is a small factory that looks at the JSON and returns the case type. For a union whose cases all look like `{"id": ...}`, the simplest rule is a `"type"` property in the payload:

```csharp
[JsonUnion(TypeClassifier = typeof(TaggedLookupClassifier))]
public union TaggedProductLookup(Product, ProductNotFound, ProductForbidden);

public sealed class TaggedLookupClassifier : JsonTypeClassifierFactory<TaggedProductLookup>
{
    public override JsonTypeClassifier CreateJsonClassifier(
        JsonTypeClassifierContext context,
        JsonSerializerOptions options)
    {
        return (ref Utf8JsonReader reader) =>
        {
            // Parse from a copy so the serializer's reader is not advanced.
            Utf8JsonReader copy = reader;
            using JsonDocument document = JsonDocument.ParseValue(ref copy);

            string? tag = document.RootElement.GetProperty("type").GetString();
            return tag switch
            {
                "product" => typeof(Product),
                "notFound" => typeof(ProductNotFound),
                "forbidden" => typeof(ProductForbidden),
                _ => throw new JsonException($"Unknown lookup type '{tag}'."),
            };
        };
    }
}
```

The classifier is a delegate that receives the reader positioned at the start of the value and returns a `Type`. Working on a copy of the reader leaves the serializer's position alone, so it can still read the chosen case afterwards. The simplified version above assumes the property exists. If it does not, `GetProperty` throws a `KeyNotFoundException`, and the endpoint returns a `500` instead of a `400`. The version in the samples repo checks that the value is an object with a `type` property and throws a `JsonException` otherwise.

With that in place, an endpoint taking a `TaggedProductLookup` accepts all three shapes:

```text
POST /lookups/tagged {"type":"product","id":1,"name":"Keyboard"}   -> product Keyboard [HTTP 200]
POST /lookups/tagged {"type":"notFound","id":7}                    -> not found 7 [HTTP 200]
POST /lookups/tagged {"type":"forbidden","id":2}                   -> forbidden 2 [HTTP 200]
POST /lookups/tagged {"type":"bogus","id":2}                       -> [HTTP 400]
```

An unknown tag throws a `JsonException`, which Minimal APIs turn into a `400`.

Mind the direction, though. Unions suit responses, where you write the case and map it to a status code, much better than requests that carry several object shapes. If a client has to send you one of several shapes, a classifier makes it work, but you have now invented a wire format. A plain request type with an explicit `kind` field is often simpler for the people calling your API.

The runnable sample for all of this, including the OpenAPI output, is in the samples repository: [`unions-across-the-wire`](https://github.com/ktoll2/dotnet-11-samples/tree/HEAD/unions-across-the-wire).

## Closed hierarchies: the same guarantee through inheritance

If you prefer a class hierarchy to a union, C# 15 adds `closed`. A closed class can only be derived from within its own assembly:

```csharp
// In the Payments assembly
public closed class PaymentResult(string orderId)
{
    public string OrderId { get; } = orderId;
}

public sealed class Approved(string orderId, string authorizationCode) : PaymentResult(orderId)
{
    public string AuthorizationCode { get; } = authorizationCode;
}

public sealed class Declined(string orderId, string reason) : PaymentResult(orderId)
{
    public string Reason { get; } = reason;
}

public sealed class RequiresReview(string orderId) : PaymentResult(orderId);
```

Every outcome shares an `OrderId`, and each adds its own data. That shared state is why this is a hierarchy and not a union. Now consume it from a different assembly that references `Payments`:

```csharp
using Payments;

static string ToUserMessage(PaymentResult result) => result switch
{
    Approved a => $"Order {a.OrderId} paid, authorization {a.AuthorizationCode}",
    Declined d => $"Order {d.OrderId} declined: {d.Reason}",
    RequiresReview r => $"Order {r.OrderId} is waiting for manual review",
};

PaymentResult[] results =
[
    new Approved("A-100", "X7F2"),
    new Declined("A-101", "insufficient funds"),
    new RequiresReview("A-102"),
];

foreach (PaymentResult result in results)
{
    Console.WriteLine(ToUserMessage(result));
}
```

```text
Order A-100 paid, authorization X7F2
Order A-101 declined: insufficient funds
Order A-102 is waiting for manual review
```

The `switch` has no discard arm (`_ => ...`), and the compiler accepts it as complete because it knows `Approved`, `Declined` and `RequiresReview` are the only subtypes. Remove the `RequiresReview` line and you get the same warning as with unions:

```text
warning CS8509: The switch expression does not handle all possible values of its input type
(it is not exhaustive). For example, the pattern 'Payments.RequiresReview' is not covered.
```

The other half of the guarantee is that nobody outside `Payments` can add a subtype and invalidate your `switch`. This line in the consuming assembly:

```csharp
public sealed class Chargeback(string orderId) : PaymentResult(orderId);
```

fails with an error, not a warning:

```text
error CS9382: 'Chargeback': cannot use a closed type 'PaymentResult' from another assembly as a base type.
```

Reach for a union when the cases are unrelated types, and a closed hierarchy when they share behavior or state.

The two-assembly example, with commands that reproduce the warning and the error, is the [`closed-hierarchies`](https://github.com/ktoll2/dotnet-11-samples/tree/HEAD/closed-hierarchies) sample.

## The smaller C# 15 additions

C# 15 has a few smaller additions too: collection expression arguments, extension indexers, and labeled `break` and `continue`. Memory safety features remain in preview. Collection expression arguments let you pass constructor arguments, such as a comparer, inside the expression:

```csharp
HashSet<string> names = [with(StringComparer.OrdinalIgnoreCase), "Alice", "ALICE", "Bob"];
// names.Count == 2
```

## Runtime Async: promising, but not yet a default

Async methods in C# have always worked by having the compiler rewrite them into state machines. Runtime Async moves suspension and resumption into the runtime itself. The visible benefits are cleaner live call stacks in profilers and debuggers, and the potential for lower overhead.

The announcement describes it as still a preview feature, enabled per project with `<Features>runtime-async=on</Features>` on `net11.0`. Other documentation says it no longer requires `EnablePreviewFeatures`. Opting in is a project-file change:

```xml
<PropertyGroup>
  <TargetFramework>net11.0</TargetFramework>
  <Features>runtime-async=on</Features>
</PropertyGroup>
```

Your async code does not change. I checked a small console app both ways: with the flag, the compiler no longer generates the nested state machine types for async methods (2 without it, 0 with it). The same `await` that used to compile into a state machine is now handled by the runtime. Either way, it is opt-in, and the .NET runtime libraries are themselves already built with it. My advice is to try it in a non-critical service and compare stack traces and latency under load, but not to flip it on across production because a release post was exciting. Measure first.

The console app, with a Makefile that builds it with the flag on and off and prints both counts, is the [`runtime-async`](https://github.com/ktoll2/dotnet-11-samples/tree/HEAD/runtime-async) sample.

## Async validation closes an old gap

Validation has always been synchronous, which is awkward the moment a rule needs I/O, such as "is this email already registered?". .NET 11 adds `AsyncValidationAttribute`, `IAsyncValidatableObject`, `Validator.ValidateObjectAsync` and `IAsyncValidateOptions<T>`, with support in Minimal APIs and Blazor forms. I tested Minimal APIs and startup options validation, not Blazor.

This matters less for what it makes possible than for what it lets you stop doing: blocking on async calls inside a validator, or moving validation into the handler where it is easy to forget.

### A property rule that needs I/O

Derive from `AsyncValidationAttribute` and override `IsValidAsync`:

```csharp
[AttributeUsage(AttributeTargets.Property | AttributeTargets.Parameter)]
public sealed class UniqueEmailAttribute : AsyncValidationAttribute
{
    protected override async Task<ValidationResult?> IsValidAsync(
        object? value,
        ValidationContext validationContext,
        CancellationToken cancellationToken)
    {
        IEmailDirectory directory = validationContext.GetRequiredService<IEmailDirectory>();

        if (value is string email && await directory.ExistsAsync(email, cancellationToken))
        {
            return new ValidationResult($"{email} is already registered.", [validationContext.MemberName!]);
        }

        return ValidationResult.Success;
    }

    protected override ValidationResult? IsValid(object? value, ValidationContext validationContext)
    {
        throw new NotSupportedException("Needs an async-aware validator.");
    }
}
```

Use it like any other attribute, next to the synchronous ones:

```csharp
public class Registration
{
    [Required, EmailAddress, UniqueEmail]
    public string Email { get; set; } = "";

    [Range(18, 120)]
    public int Age { get; set; }
}
```

The service comes from `validationContext.GetRequiredService<T>()`, so the rule can use whatever is registered in dependency injection. In a Minimal API you turn validation on with `builder.Services.AddValidation()`, and the handler only runs for a valid body:

```csharp
builder.Services.AddValidation();

app.MapPost("/registrations", (Registration registration) =>
    Results.Ok(new { registered = registration.Email }));
```

```text
POST /registrations {"email":"taken@example.com","age":30}
  -> {"title":"One or more validation errors occurred.","status":400,"errors":{"Email":["taken@example.com is already registered."]}} [HTTP 400]
```

You may have noticed the synchronous `IsValid` override. The base class still requires it. I throw from it so that anything validating without the async APIs fails loudly instead of silently skipping the rule. During request validation in the sample it was never called.

### An object rule that needs I/O

For rules that look at the whole object, implement `IAsyncValidatableObject`. It returns an `IAsyncEnumerable<ValidationResult>`, so the iterator can `await` and `yield return` as it goes:

```csharp
public class Registration : IAsyncValidatableObject
{
    // ...properties as above, plus an optional Referrer...

    public async IAsyncEnumerable<ValidationResult> ValidateAsync(
        ValidationContext validationContext,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        if (Referrer is null)
        {
            yield break;
        }

        IEmailDirectory directory = validationContext.GetRequiredService<IEmailDirectory>();

        if (!await directory.ExistsAsync(Referrer, cancellationToken))
        {
            yield return new ValidationResult("Referrer is not a registered user.", [nameof(Referrer)]);
        }
    }

    // IAsyncValidatableObject extends IValidatableObject, so this is required too.
    public IEnumerable<ValidationResult> Validate(ValidationContext validationContext)
    {
        throw new NotSupportedException("Needs an async-aware validator.");
    }
}
```

The same ordering as `IValidatableObject` applies: the object-level rule only runs when the property rules pass. A request with an already registered email, an out-of-range age and an unknown referrer reports the email and age errors, and says nothing about the referrer until those are fixed.

### Checking dependencies at startup

Options validation has an async version too. `IAsyncValidateOptions<T>` lets a validator do I/O, such as confirming that a service the app depends on is reachable:

```csharp
public sealed class DirectoryOptionsValidator(IEmailDirectory directory) : IAsyncValidateOptions<DirectoryOptions>
{
    public async Task<ValidateOptionsResult> ValidateAsync(
        string? name,
        DirectoryOptions options,
        CancellationToken cancellationToken)
    {
        if (await directory.PingAsync(options.Endpoint, cancellationToken))
        {
            return ValidateOptionsResult.Success;
        }

        return ValidateOptionsResult.Fail($"The directory at {options.Endpoint} is unreachable.");
    }

    // Called when IOptions<DirectoryOptions>.Value is read. The real check runs at startup.
    public ValidateOptionsResult Validate(string? name, DirectoryOptions options)
    {
        return ValidateOptionsResult.Skip;
    }
}
```

There is one trap in the registration. A validator registered only as `IAsyncValidateOptions<T>` was not run when I tested it, and the host started happily. Register it as `IValidateOptions<T>`, which the async interface extends, and `ValidateOnStart()` runs the async path:

```csharp
builder.Services.AddSingleton<IValidateOptions<DirectoryOptions>, DirectoryOptionsValidator>();
builder.Services
    .AddOptions<DirectoryOptions>()
    .BindConfiguration("Directory")
    .ValidateOnStart();
```

With an unreachable endpoint the host refuses to start. The failure is an unhandled exception during startup, so on Linux the process aborts with exit code 134:

```text
Microsoft.Extensions.Options.OptionsValidationException: The directory at https://unreachable.example.com is unreachable.
```

That is the behavior you want from a readiness check, but make sure your deployment treats a crash at startup as a failed deploy and not as something to restart forever.

One caution still stands. A validation rule that calls a database is a database call per request. Async keeps the thread free while it waits, which I did not measure. It does not make the call cheap.

The runnable sample, including the demo requests and the startup failure, is [`async-validation`](https://github.com/ktoll2/dotnet-11-samples/tree/HEAD/async-validation) in the samples repository.

## Library additions that remove a dependency

The base class library additions are individually small and collectively useful:

- **Zstandard compression** in `System.IO.Compression`, plus CRC32 validation of ZIP entries.
- **`LINQ FullJoin`**, along with tuple-returning overloads of `Join` and `GroupJoin`. EF Core 11 translates `FullJoin` on providers that support it.
- **Expanded `Process` APIs**: run-and-capture helpers, `StartSuspended`, and signal sending with an exit status.
- **Four in-memory stream adapters**, including `ReadOnlySequenceStream` and `StringStream`.
- **IEEE 754 `Decimal32`, `Decimal64`, and `Decimal128`**, and a generic `Complex<T>`.
- **JSON Lines output** in System.Text.Json.

None of these is a reason to upgrade. All of them are reasons a helper package you added years ago might quietly become unnecessary.

## ASP.NET Core and EF Core

For web workloads the notable items are OpenAPI 3.2 as the default document version (an earlier version can be selected explicitly), SignalR authentication refresh without reconnecting, and in Blazor a `CacheView` component that caches rendered output during static server-side rendering. An automatic circuit pause for inactive Interactive Server tabs exists but is opt-in and needs extra configuration.

EF Core 11 requires .NET 11. It generates fewer unnecessary joins in some navigation and split-query cases, improves `GroupBy` translation, and supports complex types and JSON columns on TPT and TPC mappings. SQL Server vector indexes and approximate vector search are marked experimental, so do not build anything you cannot afford to change on them.

## Performance and operations

The JIT continues its steady gains: more bounds-check and redundant-branch elimination, better devirtualization, and faster interface dispatch in Native AOT. New hardware intrinsics are mostly relevant to numeric and library authors. Operationally, two items stand out. The runtime can now write an **in-process crash report** with the managed stack trace and runtime state on Linux and macOS, which helps with the "it crashed in a container and left nothing behind" class of problems. And `MemoryCache` now exposes OpenTelemetry metrics.

The SDK got faster by default: the Native AOT CLI host and the MSBuild server are both on, so repeated builds and commands feel quicker. `dotnet test` gains `--timeout` and `--maximum-failed-tests`, which are handy in CI. Container publishing supports reproducible digests via `SOURCE_DATE_EPOCH`.

The two `dotnet test` options only exist when the solution opts in to the Microsoft.Testing.Platform runner in `global.json`:

```json
{
  "test": { "runner": "Microsoft.Testing.Platform" }
}
```

In CI the commands look like this:

```bash
# Fail the run if a test hangs, and stop early after 5 failures
dotnet test --timeout 10m --maximum-failed-tests 5

# Pin the image timestamp so identical sources produce the same digest
SOURCE_DATE_EPOCH="$(git log -1 --format=%ct)" dotnet publish -t:PublishContainer
```

## What I would leave for later

- **Runtime Async** in production, until you have measured it.
- **Anything labeled experimental or preview**: SQL Server vector search in EF Core, `Microsoft.AspNetCore.Components.AI`, `dotnetup`, composite ML-KEM and HPKE APIs.
- **MAUI changes** unless you ship MAUI. CoreCLR becomes the default runtime there, which is significant for mobile teams and irrelevant to everyone else.

## Should you upgrade?

If you are on .NET 8 or 9, you are out of support, and the decision is between moving to .NET 10 (LTS) and .NET 11 (STS).

LTS releases normally get three years of support and STS releases two, but .NET 10 shipped a year before .NET 11, so the two end on the same day, November 14, 2028. Picking .NET 11 does not shorten your support window and picking .NET 10 does not extend it. The next upgrade deadline is the same either way. What differs is maturity and features:

- **Choose .NET 10** if you want the version that has had a year of patches and ecosystem catch-up behind it, you have a large dependency tree or slow change control, and you can live without union types, closed hierarchies and async validation until your next move.
- **Choose .NET 11** if you want those features now, you are comfortable being early (some libraries and tools may lag a release), and you have capacity to run your upgrade process before the shared 2028 deadline.

Whichever you choose, put the deadline in the calendar when you decide, and not when it arrives. The habits are the same too. Upgrade in a branch, run the full test suite, compare performance and memory on a realistic workload, and read the breaking changes list before the feature list. Features are the reason people want to upgrade. Breaking changes are the reason upgrades go wrong.

The real story of this release is union types. If you adopt one thing, adopt that, in a small place first, and see whether making outcomes explicit in the type system improves your code the way I expect it will.

## Sources

- [Announcing .NET 11](https://devblogs.microsoft.com/dotnet/announcing-dotnet-11/)
- [What's new in .NET 11 (dotnet/docs)](https://github.com/dotnet/docs/blob/main/docs/core/whats-new/dotnet-11/overview.md)
- [.NET support policy](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core): release types and end-of-support dates
- [dotnet-11-samples](https://github.com/ktoll2/dotnet-11-samples): the runnable samples for this post, built and run on SDK 11.0.100
