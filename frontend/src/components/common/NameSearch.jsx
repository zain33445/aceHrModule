import React, { useId } from "react";
import { Search } from "lucide-react";

// Name search box; the suggestions come from the browser's own <datalist>.
export const NameSearch = ({ value, onChange, names = [], placeholder = "Search by name…", className = "" }) => {
  const listId = useId();
  const options = [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return (
    <div className={`flex items-center gap-2 bg-white border border-neutral-400 rounded-lg px-4 py-3 ${className}`}>
      <Search size={14} className="text-neutral-400 shrink-0" />
      <input
        type="search"
        list={listId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="flex-1 min-w-0 text-sm text-neutral-800 bg-transparent border-none outline-none"
      />
      <datalist id={listId}>
        {options.map((name) => <option key={name} value={name} />)}
      </datalist>
    </div>
  );
};
