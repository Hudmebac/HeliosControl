"use client"

import { useState, useEffect } from "react";
import { useApiKey } from "@/hooks/use-api-key";
import { useDataSource, hasCommandCentreAddress } from "@/hooks/use-data-source";
import Link from "next/link";
import { DashboardGrid } from "@/components/dashboard/DashboardGrid";
import { Loader2, AlertCircle, Settings, Sunrise, LineChart, Car, Clock, HandCoins, BookUserIcon, Gift, BatteryMedium, Calculator } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

export default function HomePage() {
  const { apiKey, isLoading: isApiKeyHookLoading } = useApiKey();
  // With Command Centre configured the inverter is reachable directly, so a
  // cloud key is not a prerequisite for seeing live data.
  const { dataSource, isCommandCentre } = useDataSource();
  const canReadLocally = isCommandCentre || hasCommandCentreAddress(dataSource);
  const [isClient, setIsClient] = useState(false);
  // A permanent spinner is the one thing this page must never do: if the
  // scripts fail or hydration stalls, say so instead of spinning forever.
  const [isSlowStart, setIsSlowStart] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setIsSlowStart(true), 6000);

    // Only a script that failed to load justifies replacing the page: a
    // background fetch failing is handled by the dashboard itself.
    const onError = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.tagName !== "SCRIPT") return;
      setRuntimeError("A script from this build failed to load, so the page could not start.");
    };

    // Resource errors do not bubble, so listen in the capture phase.
    window.addEventListener("error", onError, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("error", onError, true);
    };
  }, []);

  useEffect(() => {
    setIsClient(true);
  }, []);

  const handleGivEnergyCloudClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!isClient || window.innerWidth > 768) return; // Only apply logic on client-side for mobile

    event.preventDefault(); // Prevent default navigation
    const appUrl = 'givenergy://'; // Custom URL scheme for GivEnergy app (assumed)
    const storeUrl = 'https://play.google.com/store/apps/details?id=com.mobile.givenergy&utm_source=emea_Med';

    // Attempt to open the app
    window.location.href = appUrl;

    // Set a timer to redirect to the store if the app doesn't open
    const timer = setTimeout(() => {
      window.open(storeUrl, '_blank');
    }, 500); // 500ms delay

    // Clear the timer if the user navigates away (app opens)
    const onBlur = () => {
      clearTimeout(timer);
      window.removeEventListener('blur', onBlur);
    };
    window.addEventListener('blur', onBlur);
  };


  if (runtimeError) {
    return (
      <div className="mx-auto max-w-xl py-10">
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Helios Control could not start</AlertTitle>
          <AlertDescription>
            {runtimeError}
            <span className="mt-2 block text-xs opacity-80">
              This usually means a script from an older version of the app failed to load. A reload
              normally fixes it; if it persists, the deploy and the page are out of step.
            </span>
          </AlertDescription>
        </Alert>
        <Button className="mt-4" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
    );
  }

  if (isApiKeyHookLoading || !isClient) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[calc(100vh-10rem)] text-center">
        <Loader2 className="h-12 w-12 animate-spin text-primary mb-4" />
        <p className="text-lg text-muted-foreground">Loading Dashboard...</p>
        {isSlowStart && (
          <div className="mt-4 max-w-md space-y-3 px-4">
            <p className="text-sm text-muted-foreground">
              This is taking longer than usual. If it stays here, a script probably failed to load —
              reload the page, and check the browser console for a 404 on <code>/_next/static</code>.
            </p>
            <Button variant="outline" onClick={() => window.location.reload()}>
              Reload
            </Button>
          </div>
        )}
        <noscript>
          <p className="mt-4 max-w-md px-4 text-sm text-destructive">
            Helios Control needs JavaScript. Enable it, or open the app in a browser that has it.
          </p>
        </noscript>
      </div>
    );
  }

  return (
    <div className="w-full space-y-6">
      {apiKey || canReadLocally ? (
        <>
          <DashboardGrid apiKey={apiKey} />
          <div className="mt-8 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <a href="https://heliosaj.netlify.app/" target="_blank" rel="noopener noreferrer" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
                <Sunrise className="h-8 w-8 text-primary mb-3" />
                <h3 className="text-lg font-semibold">Solar Forecast</h3>
                <p className="text-sm text-muted-foreground text-center">
                  Forecast your solar generation (Helios Heggie).
                </p>
            </a>
            
            <Link href="/tariffs" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>            
              <HandCoins className="h-8 w-8 text-primary mb-3" />
              <h3 className="text-lg font-semibold">The Financials</h3>
              <p className="text-sm text-muted-foreground text-center">
                View cost and compare electricity tariffs.
              </p>
            </Link>

            <Link href="/ev-charger" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <Car className="h-8 w-8 text-primary mb-3" style={{ color: '#ff8c00' }} />
              <h3 className="text-lg font-semibold">EV Charger</h3>
              <p className="text-sm text-muted-foreground text-center">
                Manage and monitor your EV charger.
              </p>
            </Link>
            
            <Link href="/costs" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <Calculator className="h-8 w-8 text-primary mb-3" />
              <h3 className="text-lg font-semibold">Costs</h3>
              <p className="text-sm text-muted-foreground text-center">
                Rate periods and a running cost, measured from your own inverter.
              </p>
            </Link>

            <Link href="/battery-options" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <BatteryMedium className="h-8 w-8 text-primary mb-3" />
              <h3 className="text-lg font-semibold">Battery Options</h3>
              <p className="text-sm text-muted-foreground text-center">
                Reserve and charge targets, read and written through Command Centre on your PC.
              </p>
            </Link>

            <Link href="/timed-charge" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <Clock className="h-8 w-8 text-primary mb-3" />
              <h3 className="text-lg font-semibold">Timed Charge</h3>
              <p className="text-sm text-muted-foreground text-center">
                Manage Battery Charge Times.
              </p>
            </Link>

            <Link href="/history" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <LineChart className="h-8 w-8 text-primary mb-3" />
              <h3 className="text-lg font-semibold">Energy Flow Data</h3>
              <p className="text-sm text-muted-foreground text-center">
                Historical energy flow and performance.
              </p>
            </Link>
            <Link href="/guide" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <BookUserIcon className="h-8 w-8 text-primary mb-3" style={{ color: '#ff8c00' }} />
              <h3 className="text-lg font-semibold">Helios Guide</h3>
              <p className="text-sm text-muted-foreground text-center">
              Comprehensive guide.
              </p>
            </Link>

            

            <Link href="/octopus-referral" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <Gift className="h-8 w-8 text-primary mb-3" />
              <h3 className="text-lg font-semibold">Octopus Referral</h3>
              <p className="text-sm text-muted-foreground text-center">
                Get £50 credit if you switch, I recommend Octopus Energy.
              </p>
            </Link>

            <Link href="/donate" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <HandCoins className="h-8 w-8 text-primary mb-3" />
              <h3 className="text-lg font-semibold">Support This App</h3>
              <p className="text-sm text-muted-foreground text-center">
                If you find Helios useful, consider a donation to support development.
              </p>
            </Link>
            <Link href="/aj_renewables_info" className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}>
              <img src="https://heliosaj.netlify.app/favicon.ico" alt="AJ Renewables" className="h-12 w-auto mb-" />
              <h3 className="text-lg font-semibold">AJ Renewables</h3>
              <p className="text-sm text-muted-foreground text-center">
                Your Trusted Partner for Renewable Energy Solutions.
              </p>
            </Link>

            <a
              href={'https://givenergy.cloud/dashboard'}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleGivEnergyCloudClick}
              className="flex flex-col items-center justify-center rounded-lg border p-6 shadow-sm transition-colors hover:bg-muted/50 cursor-pointer h-48" style={{ borderColor: '#ff8c00' }}
            >
              <img src="https://heliosaj.netlify.app/_next/image?url=%2Fimages%2FGEIcon.webp&w=32&q=75" alt="GivEnergy Icon" className="h-8 w-auto mb-3" />
              <h3 className="text-lg font-semibold">GivEnergy </h3>
              <p className="text-sm text-muted-foreground text-center">
                GivEnergy App / Cloud dashboard.
              </p>
            </a>
          </div>
        </>
      ) : (
        <Alert variant="default" className="mt-8">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Welcome to Helios Control!</AlertTitle>
          <AlertDescription>
            To get started, please add your GivEnergy API key.
            <br />
            You can do this by clicking the{" "}
            <Settings className="inline-block h-4 w-4 mx-1" /> settings icon in the header.
            <br />
            Once your GivEnergy API key has been saved, your dashboard will load automatically.
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
