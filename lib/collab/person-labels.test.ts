import { personLabels } from "./person-labels"

it("tells two people of one name apart, and leaves everybody else's name alone", () => {
  const labels = personLabels([
    { userId: "usr_1", displayName: "Li Wei" },
    { userId: "usr_2", displayName: "Li Wei" },
    { userId: "usr_3", displayName: "Ada" },
    { userId: "usr_4", displayName: "" },
  ])
  expect([...labels.values()]).toEqual(["Li Wei (usr_1)", "Li Wei (usr_2)", "Ada", "usr_4"])
})
