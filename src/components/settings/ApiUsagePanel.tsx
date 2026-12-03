"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Gauge, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { useApiUsage } from "@/hooks/use-api-usage";
import { useAppSettings } from "@/hooks/use-app-settings";
import {
  API_CALL_GROUPS,
  API_GROUP_LABELS,
  CALLS_PER_SNAPSHOT,
  DEFAULT_MONTHLY_BUDGET,
  MIN_MONTHLY_BUDGET,
  MAX_MONTHLY_BUDGET,
  estimateMonthlyCalls,
} from "@/lib/api-usage";
import { cn } from "@/lib/utils";

/**
 * Shows how much of the GivEnergy cloud allowance the account has used and
 * what the current poll interval will cost over a month.
 *
 * The numbers come from the app server, so every device shows the same tally.
 */
export function ApiUsagePanel() {
  const { usage, setBudget, resetUsage } = useApiUsage();
  const { refreshInterval } = useAppSettings();
  const [budgetInput, setBudgetInput] = useState<string>(String(usage.budget || DEFAULT_MONTHLY_BUDGET));
  const [confirmReset, setConfirmReset] = useState(false);

  // The tally arrives from the server just after the panel opens.
  useEffect(() => {
    setBudgetInput(String(usage.budget));
  }, [usage.budget]);

  const projectedMonthly = estimateMonthlyCalls(refreshInterval);
  const overBudget = projectedMonthly > usage.budget;
  const nearLimit = usage.percentUsed >= 80;

  const handleSaveBudget = async () => {
    const parsed = Number(budgetInput);
    if (!Number.isFinite(parsed)) return;
    setBudgetInput(String(Math.min(MAX_MONTHLY_BUDGET, Math.max(MIN_MONTHLY_BUDGET, Math.round(parsed)))));
    await setBudget(parsed);
  };

  const handleReset = () => {
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    void resetUsage();
    setConfirmReset(false);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-md border p-3 space-y-3">
        <div className="flex items-center justify-between text-sm">
          <span className="flex items-center font-medium">
            <Gauge className="mr-2 h-4 w-4 text-muted-foreground" />
            {usage.month || "This month"}
          </span>
          <span className="text-muted-foreground">
            {usage.total.toLocaleString()} / {usage.budget.toLocaleString()} calls
          </span>
        </div>

        <Progress value={usage.percentUsed} className={cn(nearLimit && "text-destructive")} />

        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="rounded bg-muted/50 p-2">
            <p className="text-lg font-semibold leading-none">{usage.today.toLocaleString()}</p>
            <p className="text-xs text-muted-foreground pt-1">Today</p>
          </div>
          <div className="rounded bg-muted/50 p-2">
            <p className="text-lg font-semibold leading-none">{usage.remaining.toLocaleString()}</p>
            <p className="text-xs text-muted-foreground pt-1">Remaining</p>
          </div>
          <div className="rounded bg-muted/50 p-2">
            <p className="text-lg font-semibold leading-none">{Math.round(usage.percentUsed)}%</p>
            <p className="text-xs text-muted-foreground pt-1">Used</p>
          </div>
        </div>

        {(usage.exhausted || nearLimit) && (
          <p className="flex items-start gap-2 text-xs text-destructive">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            {usage.exhausted
              ? "Allowance used up. Automatic refreshing is paused until the counter resets or you raise the allowance."
              : "You are close to this month's allowance. Consider a longer refresh interval."}
          </p>
        )}
      </div>

      <div className="space-y-1 text-xs text-muted-foreground">
        <p>
          A dashboard refresh costs {CALLS_PER_SNAPSHOT} calls (power flow, meter totals, EV status).
        </p>
        <p className={cn(overBudget && "text-destructive font-medium")}>
          At a {refreshInterval >= 60 ? `${Math.round(refreshInterval / 60)} minute` : `${refreshInterval} second`}{" "}
          interval you would use about {projectedMonthly.toLocaleString()} calls a month
          {overBudget ? ` — more than your ${usage.budget.toLocaleString()} allowance.` : "."}
        </p>
      </div>

      <Separator />

      <div className="space-y-2">
        <Label className="text-sm font-medium">Calls this month by area</Label>
        <div className="space-y-1">
          {API_CALL_GROUPS.filter((group) => usage.groups[group] > 0).map((group) => (
            <div key={group} className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">{API_GROUP_LABELS[group]}</span>
              <span className="font-medium">{usage.groups[group].toLocaleString()}</span>
            </div>
          ))}
          {usage.total === 0 && (
            <p className="text-xs text-muted-foreground">No calls recorded yet.</p>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Counted on the app server, so a phone, a laptop and this browser all share one tally.
        </p>
      </div>

      <Separator />

      <div className="space-y-2">
        <Label htmlFor="api-budget" className="text-sm font-medium">
          Monthly allowance
        </Label>
        <div className="flex gap-2">
          <Input
            id="api-budget"
            type="number"
            min={MIN_MONTHLY_BUDGET}
            max={MAX_MONTHLY_BUDGET}
            step={500}
            value={budgetInput}
            onChange={(event) => setBudgetInput(event.target.value)}
          />
          <Button type="button" variant="outline" onClick={handleSaveBudget}>
            Save
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          GivEnergy allows about {DEFAULT_MONTHLY_BUDGET.toLocaleString()} calls a month per account and
          charges for extra. Adjust this to match your plan.
        </p>
      </div>

      <Button
        type="button"
        variant={confirmReset ? "destructive" : "outline"}
        className="w-full"
        onClick={handleReset}
        onBlur={() => setConfirmReset(false)}
      >
        <RotateCcw className="mr-2 h-4 w-4" />
        {confirmReset ? "Confirm reset of this month's counter" : "Reset counter"}
      </Button>
    </div>
  );
}
