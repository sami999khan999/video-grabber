"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";

export default function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60 * 1000,
        retry: 1,
      },
    },
  }));

  // The app says when it has to draw without the graphics card: see .vg-calm in wall.css
  useEffect(() => {
    document.documentElement.classList.toggle("vg-calm", (window as { __VG_CALM?: boolean }).__VG_CALM === true);
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      {children}
    </QueryClientProvider>
  );
}
