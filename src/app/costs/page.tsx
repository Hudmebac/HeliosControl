"use client";

/**
 * Cost from metered kWh and a tariff the owner can configure.
 *
 * The readings come from Command Centre when it is available, so the figure
 * keeps updating while the GivEnergy API is unavailable.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, PlusCircle, RefreshCw, Save, Trash2 } from "lucide-react";
import { useTariff } from "@/hooks/use-tariff";
import { useCostLedger } from "@/hooks/use-cost-ledger";
import { formatMoney, summariseCost, type TariffPeriod, type TariffSettings } from "@/lib/tariff";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

function newPeriod(index: number): TariffPeriod {
  return {
    id: `period-${Date.now()}-${index}`,
    label: `Period ${index}`,
    start: "00:00",
    end: "00:00",
    ratePence: 0,
  };
}

export default function CostsPage() {
  const { tariff, save, isLoaded, problems } = useTariff();
  const { ledger, source, error, isLoading, lastUpdated, refresh } = useCostLedger(tariff);
  const [draft, setDraft] = useState<TariffSettings | null>(null);
  const [saved, setSaved] = useState(false);

  // Edit a copy, so a half-typed tariff never changes the running costs.
  const edited = draft ?? tariff;

  const summary = useMemo(
    () => summariseCost(edited, ledger.importKwhByPeriod, ledger.exportKwh),
    [edited, ledger]
  );

  const update = (changes: Partial<TariffSettings>) => {
    setSaved(false);
    setDraft({ ...edited, ...changes });
  };

  const updatePeriod = (id: string, changes: Partial<TariffPeriod>) => {
    update({
      periods: edited.periods.map((period) =>
        period.id === id ? { ...period, ...changes } : period
      ),
    });
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold">Costs</h1>
          <p className="text-sm text-muted-foreground">
            Import and export cost from the inverter&apos;s own meter readings, at the rates you set
            here. Works from Command Centre, so it keeps going when the API does not.
          </p>
        </div>
        <Button variant="default" asChild className="w-fit shrink-0">
          <Link href="/">
            <ArrowLeft className="mr-2 h-4 w-4" />
            Dashboard
          </Link>
        </Button>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Readings are not arriving</AlertTitle>
          <AlertDescription>
            {error}
            <span className="mt-1 block text-xs opacity-80">
              Cost still reflects whatever has been measured today; nothing is estimated.
            </span>
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Today</CardTitle>
          <CardDescription>
            {source === "command-centre"
              ? "Measured from Command Centre readings on your PC."
              : source === "cloud"
                ? "Measured from the GivEnergy cloud API."
                : "Waiting for the first reading."}
            {ledger.startedAt
              ? ` Counting since ${new Date(ledger.startedAt).toLocaleTimeString()}.`
              : ""}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <div>
              <p className="text-xs text-muted-foreground">Total</p>
              {/* No readings yet means no usage to price; the standing charge
                  alone is shown once something has actually been measured. */}
              <p className="text-2xl font-bold">
                {ledger.lastAt ? formatMoney(summary.totalPence) : "—"}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Import</p>
              <p className="text-lg">{ledger.lastAt ? formatMoney(summary.importPence) : "—"}</p>
              <p className="text-xs text-muted-foreground">{summary.importKwh.toFixed(2)} kWh</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Standing charge</p>
              <p className="text-lg">{formatMoney(summary.standingPence)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Export credit</p>
              <p className="text-lg">
                {summary.exportCreditPence > 0
                  ? `-${formatMoney(summary.exportCreditPence)}`
                  : formatMoney(0)}
              </p>
              <p className="text-xs text-muted-foreground">{summary.exportKwh.toFixed(2)} kWh</p>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-2">Period</th>
                  <th className="py-2">Time</th>
                  <th className="py-2 text-right">Rate</th>
                  <th className="py-2 text-right">kWh</th>
                  <th className="py-2 text-right">Cost</th>
                </tr>
              </thead>
              <tbody>
                {summary.byPeriod.map(({ period, kwh, pence }) => (
                  <tr key={period.id} className="border-b last:border-0">
                    <td className="py-2">{period.label}</td>
                    <td className="py-2 text-muted-foreground">
                      {period.start}–{period.end}
                    </td>
                    <td className="py-2 text-right">{period.ratePence.toFixed(2)}p</td>
                    <td className="py-2 text-right">{kwh.toFixed(2)}</td>
                    <td className="py-2 text-right">{formatMoney(pence)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" onClick={() => void refresh()} disabled={isLoading}>
              <RefreshCw className="mr-2 h-4 w-4" />
              Read now
            </Button>
            <p className="text-xs text-muted-foreground">
              {lastUpdated
                ? `Last reading ${new Date(lastUpdated).toLocaleTimeString()}.`
                : "No reading yet."}{" "}
              Readings arrive every minute while this page is open.
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Your tariff</CardTitle>
          <CardDescription>
            Periods must cover the whole day and must not overlap. A period whose end is earlier
            than its start runs over midnight.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="standing">Standing charge (p per day)</Label>
              <Input
                id="standing"
                type="number"
                min={0}
                step="0.01"
                value={edited.standingChargePence}
                onChange={(event) => update({ standingChargePence: Number(event.target.value) })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="export">Export rate (p per kWh)</Label>
              <Input
                id="export"
                type="number"
                min={0}
                step="0.01"
                value={edited.exportRatePence}
                onChange={(event) => update({ exportRatePence: Number(event.target.value) })}
              />
            </div>
          </div>

          <div className="space-y-3">
            {edited.periods.map((period) => (
              <div key={period.id} className="grid grid-cols-2 items-end gap-2 sm:grid-cols-12">
                <div className="col-span-2 space-y-1 sm:col-span-4">
                  <Label htmlFor={`label-${period.id}`}>Name</Label>
                  <Input
                    id={`label-${period.id}`}
                    value={period.label}
                    onChange={(event) => updatePeriod(period.id, { label: event.target.value })}
                  />
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`start-${period.id}`}>From</Label>
                  <Input
                    id={`start-${period.id}`}
                    type="time"
                    value={period.start}
                    onChange={(event) => updatePeriod(period.id, { start: event.target.value })}
                  />
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`end-${period.id}`}>To</Label>
                  <Input
                    id={`end-${period.id}`}
                    type="time"
                    value={period.end}
                    onChange={(event) => updatePeriod(period.id, { end: event.target.value })}
                  />
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`rate-${period.id}`}>p/kWh</Label>
                  <Input
                    id={`rate-${period.id}`}
                    type="number"
                    min={0}
                    step="0.01"
                    value={period.ratePence}
                    onChange={(event) =>
                      updatePeriod(period.id, { ratePence: Number(event.target.value) })
                    }
                  />
                </div>
                <div className="sm:col-span-2">
                  <Button
                    variant="ghost"
                    className="w-full"
                    onClick={() =>
                      update({ periods: edited.periods.filter((row) => row.id !== period.id) })
                    }
                    aria-label={`Remove ${period.label}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>

          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              update({ periods: [...edited.periods, newPeriod(edited.periods.length + 1)] })
            }
          >
            <PlusCircle className="mr-2 h-4 w-4" />
            Add period
          </Button>

          {problems.length > 0 && (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>This tariff has gaps or overlaps</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-4">
                  {problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          <div className="flex items-center gap-3">
            <Button
              onClick={() => {
                save(edited);
                setDraft(null);
                setSaved(true);
              }}
              disabled={!isLoaded}
            >
              <Save className="mr-2 h-4 w-4" />
              Save tariff
            </Button>
            {saved && <p className="text-xs text-green-600">Saved in this browser.</p>}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
