"use client";

/**
 * Battery options, read and written through Command Centre.
 *
 * GivEnergy only exposes these through its cloud API, which a throttled key
 * blocks. Command Centre on the home PC reads and writes the same registers via
 * GivTCP, so this page talks to it directly and costs no API calls.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, Loader2, RefreshCw, Save } from "lucide-react";
import { getDataSourceSnapshot } from "@/hooks/use-data-source";
import {
  getLocalBatteryOptions,
  saveLocalBatteryOptions,
  type BatteryOptions,
} from "@/lib/command-centre";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Field = keyof BatteryOptions;

const FIELDS: { key: Field; label: string; help: string }[] = [
  {
    key: "reservePercent",
    label: "Battery reserve (%)",
    help: "The battery stops discharging at this level and holds it back for outages.",
  },
  {
    key: "chargeTargetPercent",
    label: "Charge target (%)",
    help: "How full a timed charge goes before it stops.",
  },
  {
    key: "dischargeTargetPercent",
    label: "Discharge target (%)",
    help: "How low a timed discharge goes before it stops.",
  },
];

export default function BatteryOptionsPage() {
  const [options, setOptions] = useState<BatteryOptions | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hasAddress, setHasAddress] = useState(true);

  const config = useCallback(() => {
    const source = getDataSourceSnapshot();
    return source.baseUrl.trim()
      ? { baseUrl: source.baseUrl, token: source.token }
      : null;
  }, []);

  const load = useCallback(async () => {
    setIsLoading(true);
    setStatus(null);
    setError(null);

    const target = config();
    setHasAddress(Boolean(target));
    if (!target) {
      setIsLoading(false);
      return;
    }

    try {
      setOptions(await getLocalBatteryOptions(target));
      setStatus("Read from the inverter by Command Centre.");
    } catch (failure: unknown) {
      setOptions(null);
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setIsLoading(false);
    }
  }, [config]);

  useEffect(() => {
    void load();
  }, [load]);

  const update = (key: Field, value: string) => {
    setOptions((current) => (current ? { ...current, [key]: Number(value) } : current));
    setStatus(null);
  };

  const save = async () => {
    const target = config();
    if (!target || !options) return;
    setIsSaving(true);
    setError(null);
    try {
      setOptions(await saveLocalBatteryOptions(target, options));
      setStatus("Saved to the inverter by Command Centre.");
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Battery Options</h1>
          <p className="text-sm text-muted-foreground">
            Reserve and charge targets, read and written by Command Centre on your PC. Uses no
            GivEnergy API calls.
          </p>
        </div>
        <Button variant="default" asChild className="shrink-0">
          <Link href="/">
            <ArrowLeft className="mr-2 h-4 w-4" />
            Dashboard
          </Link>
        </Button>
      </div>

      {!hasAddress && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>No Command Centre address</AlertTitle>
          <AlertDescription>
            Set the Command Centre address in Settings → Data Source, then try again.
          </AlertDescription>
        </Alert>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Could not read from Command Centre</AlertTitle>
          <AlertDescription>
            Check that the service is running in GivTCP mode (settings.energy.givtcpUrl) and that
            the address in Settings → Data Source matches it.
            <span className="mt-1 block text-xs opacity-80">{error}</span>
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Battery settings</CardTitle>
          <CardDescription>
            These values come from the inverter itself, not the cloud, so they keep working when
            the API key is throttled.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {FIELDS.map((field) => (
            <div key={field.key} className="space-y-1">
              <Label htmlFor={field.key}>{field.label}</Label>
              <Input
                id={field.key}
                type="number"
                min={0}
                max={100}
                placeholder={isLoading ? "Loading…" : "—"}
                value={options ? options[field.key] : ""}
                disabled={!options || isSaving}
                onChange={(event) => update(field.key, event.target.value)}
              />
              <p className="text-xs text-muted-foreground">{field.help}</p>
            </div>
          ))}
          {status && <p className="text-xs text-muted-foreground">{status}</p>}
        </CardContent>
        <CardFooter className="flex flex-wrap items-center gap-2">
          <Button onClick={save} disabled={!options || isSaving}>
            {isSaving ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Save className="mr-2 h-4 w-4" />
            )}
            Save to inverter
          </Button>
          <Button variant="outline" onClick={() => void load()} disabled={isLoading}>
            {isLoading ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="mr-2 h-4 w-4" />
            )}
            Read again
          </Button>
          <p className="w-full text-xs text-muted-foreground">
            Saving needs <code>allowWrites</code> enabled on the Command Centre service; otherwise
            it refuses the write and says so.
          </p>
        </CardFooter>
      </Card>
    </div>
  );
}
