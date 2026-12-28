import "./no-eval.ts";
// Before the router reads the address.
import "./linkSecret.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { queryClient, setApiErrorHandler } from "./api.ts";
import { handleSignedOut, router } from "./router.tsx";
import "./styles.css";
import "./live/phone/phone.css";

setApiErrorHandler(handleSignedOut);

const element = document.getElementById("root");
if (!element) throw new Error("index.html has no #root element");
createRoot(element).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
