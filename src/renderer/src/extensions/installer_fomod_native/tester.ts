import { SetupError } from "@/util/CustomErrors";

import type {
  ISupportedResult,
  ITestSupportedDetails,
} from "../mod_management/types/TestSupported";
import { VortexModTester } from "./utils/VortexModTester";

/**
 * Test if files are supported by the FOMOD installer
 */
export const testSupported = async (
  files: string[],
  details: ITestSupportedDetails | undefined,
  isBasic: boolean,
): Promise<ISupportedResult> => {
  if (!isBasic && details && details.hasXmlConfigXML === false) {
    return {
      supported: false,
      requiredFiles: [],
    };
  }

  try {
    const testerInstance = await VortexModTester.create();
    return testerInstance.testSupport(files, isBasic ? ["Basic"] : ["XmlScript"]);
  } catch (err) {
    if (!(err instanceof SetupError) || err.component !== "fomod-native") throw err;
    const interactive =
      details?.hasXmlConfigXML ??
      files.some((file) =>
        /(?:^|[\\/])fomod[\\/](?:.*[\\/])?(?:moduleconfig|script)\.xml$/i.test(file),
      );
    if (interactive) throw err;
    return { supported: false, requiredFiles: [] };
  }
};
