import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { client, orpc } from "../lib/api";

export const useAuthorizedBranches = () => useQuery({ ...orpc.identity.listBranches.queryOptions(), staleTime: 5 * 60_000 });
export const useAuthorizedRegions = () => useQuery({ ...orpc.identity.listRegions.queryOptions(), staleTime: 5 * 60_000 });

export function useExpenses(input: { from: string; to: string; branchId?: string; category?: "parcel" | "bag" | "transit" | "person" | "other"; status?: "active" | "voided" }) {
  return useQuery({ ...orpc.operationsFinance.expensesList.queryOptions({ input }), refetchOnWindowFocus: false });
}
export const useDayEndPreview = (input: { closeDate: string; scopeType: "hub" | "region"; scopeId?: string }) => useQuery({ ...orpc.operationsFinance.dayEndPreview.queryOptions({ input }), enabled: Boolean(input.scopeId), refetchOnWindowFocus: false });
export const useDailyReports = (input: { from: string; to: string; scopeType: "hub" | "region"; scopeId?: string }) => useQuery({ ...orpc.operationsFinance.dailyReports.queryOptions({ input }), enabled: Boolean(input.scopeId), refetchOnWindowFocus: false });

export function useExpenseCreate() {
  const qc = useQueryClient();
  return useMutation({ ...orpc.operationsFinance.expenseCreate.mutationOptions(), onSuccess: () => { void qc.invalidateQueries(); } });
}
export function useExpenseVoid() {
  const qc = useQueryClient();
  return useMutation({ ...orpc.operationsFinance.expenseVoid.mutationOptions(), onSuccess: () => { void qc.invalidateQueries(); } });
}
export function useDayEndClose() {
  const qc = useQueryClient();
  return useMutation({ ...orpc.operationsFinance.dayEndClose.mutationOptions(), onSuccess: () => { void qc.invalidateQueries(); } });
}

export { client };
