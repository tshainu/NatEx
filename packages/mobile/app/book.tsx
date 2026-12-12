import { RoleGate } from "../components/natex/role-gate";
import TransportBookScreen from "./(transport)/book";

export default function BookScreen() {
  return (
    <RoleGate allow={["transport"]}>
      <TransportBookScreen />
    </RoleGate>
  );
}
