"use client";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatCountry } from "@/lib/analytics/format";
import { UNKNOWN_COUNTRY } from "@/lib/analytics/validation";
import { cn } from "@/lib/utils";
import { Globe } from "lucide-react";

interface CountryFilterProps {
  /** Countries in the selected range; undefined until the first response. */
  available: string[] | undefined;
  selected: string[];
  onChange: (countries: string[]) => void;
}

/**
 * What the filter lists: the available countries, then selected ones the
 * range no longer has, so a selection can always be undone; "unknown" last.
 * Empty when there is nothing to choose: no call in the range has a country.
 */
export function countryOptions(available: string[] | undefined, selected: string[]): string[] {
  const all = new Set([...(available ?? []), ...selected]);
  const known = [...all].filter((c) => c !== UNKNOWN_COUNTRY);
  if (known.length === 0 && selected.length === 0) return [];
  return all.has(UNKNOWN_COUNTRY) ? [...known, UNKNOWN_COUNTRY] : known;
}

/** Country filter of the invocation lists (#47). Not rendered without a country to choose. */
export function CountryFilter({ available, selected, onChange }: CountryFilterProps) {
  const options = countryOptions(available, selected);
  if (options.length === 0) return null;

  const toggle = (country: string) =>
    onChange(
      selected.includes(country) ? selected.filter((c) => c !== country) : [...selected, country],
    );

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="gap-2 text-xs">
          <Globe className="h-3 w-3" />
          Country
          {selected.length > 0 && (
            <Badge variant="secondary" className="ml-1 text-xs">
              {selected.length}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-60 p-2" align="start">
        <div className="max-h-72 space-y-1 overflow-y-auto">
          {options.map((country) => (
            <button
              type="button"
              key={country}
              aria-pressed={selected.includes(country)}
              className={cn(
                "flex w-full items-center rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                selected.includes(country) ? "bg-accent text-accent-foreground" : "hover:bg-muted",
              )}
              onClick={() => toggle(country)}
            >
              {country === UNKNOWN_COUNTRY ? "Unknown" : formatCountry(country)}
            </button>
          ))}
        </div>
        {selected.length > 0 && (
          <button
            type="button"
            className="mt-1 w-full rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted"
            onClick={() => onChange([])}
          >
            Clear all
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}
