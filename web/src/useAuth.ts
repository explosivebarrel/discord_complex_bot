import { useMe } from "./queries";

export function useAuth() {
  const { data: me = null, isLoading: loading, error } = useMe();
  const errMsg = error instanceof Error && error.message !== "unauthorized" ? error.message : null;
  return { me, loading, error: errMsg };
}
