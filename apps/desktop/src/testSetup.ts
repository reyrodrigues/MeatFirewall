import { configure } from "@testing-library/react"

// The default of one second is too short when every suite runs at once.
configure({ asyncUtilTimeout: 5000 })
