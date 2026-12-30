import React from "react";
import { Button, Checkbox } from "react-bootstrap";
import { useTranslation } from "react-i18next";
import { useSelector } from "react-redux";

import { Modal } from "../../../controls/api";
import { activeGameId } from "../../../util/selectors";

export interface IDuplicatesMap {
  gameId: string;
  duplicates: Array<{ name: string; ids: string[] }>;
  preselected: string[];
}

export interface IRemoveDuplicateMap {
  [modId: string]: string;
}

interface IBaseProps {
  visible: boolean;
  onHide: () => void;
  onDismiss: () => void;
  onGetDuplicates: () => IDuplicatesMap | undefined;
  onRemoveMods: (gameId: string, remove: IRemoveDuplicateMap) => void;
  openDuplicateLocation: (modId: string) => void;
  getModInfo: (gameMode: string, modId: string) => string;
}

export default function DuplicatesDialog(props: IBaseProps) {
  const { visible, onHide, onGetDuplicates, onRemoveMods, openDuplicateLocation, getModInfo } =
    props;
  const [t] = useTranslation();
  const gameMode = useSelector(activeGameId);
  const [checked, setChecked] = React.useState<string[]>([]);
  const [data, setData] = React.useState<IDuplicatesMap>();
  const duplicates = data && data.gameId === gameMode ? data.duplicates : [];
  const onSetChecked = (modId: string) =>
    setChecked((ids) => (ids.includes(modId) ? ids.filter((id) => id !== modId) : [...ids, modId]));

  const submitted = React.useRef(false);
  const dismiss = () => {
    if (!submitted.current) props.onDismiss();
    submitted.current = true;
    onHide();
  };
  React.useEffect(() => {
    if (!visible) return;
    submitted.current = false;
    return () => {
      if (!submitted.current) props.onDismiss();
    };
  }, [visible]);

  const canRemove =
    checked.length > 0 &&
    duplicates.length > 0 &&
    duplicates.every(({ ids }) => ids.some((id) => !checked.includes(id)));
  const removeMods = () => {
    if (!canRemove) return;
    const removeMap: IRemoveDuplicateMap = Object.create(null);
    for (const { ids } of duplicates) {
      const survivor = ids.find((id) => !checked.includes(id));
      if (survivor === undefined) return;
      for (const id of ids) {
        if (checked.includes(id)) removeMap[id] = survivor;
      }
    }
    submitted.current = true;
    onRemoveMods(gameMode, removeMap);
    onHide();
  };

  React.useEffect(() => {
    const duplicateData = visible ? onGetDuplicates() : undefined;
    setData(duplicateData);
    setChecked(duplicateData?.preselected ?? []);
  }, [gameMode, visible]);

  const getInfo = React.useCallback(
    (modId) => {
      return getModInfo(gameMode, modId);
    },
    [getModInfo, gameMode],
  );

  const renderDuplicates = duplicates.map(({ name, ids }, idx) => {
    return (
      <DuplicateSegment
        key={name + idx}
        checked={checked}
        entries={ids}
        modName={name}
        onSetCheckbox={onSetChecked}
        getModInfo={getInfo}
        openDuplicateLocation={openDuplicateLocation}
      />
    );
  });

  const paragraph = t(
    "Vortex may have pre-selected some of the mods for you " +
      "(if they were not referenced by any of your profiles) It's always a good " +
      "idea to double check the mod itself in the staging folder before removing " +
      "anything. The selected mods will be removed.",
  );

  return (
    <Modal show={visible} onHide={dismiss}>
      <Modal.Header>
        <Modal.Title>{t("Choose Duplicates")}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {paragraph}
        {renderDuplicates}
      </Modal.Body>
      <Modal.Footer>
        <Button onClick={dismiss}>{t("Cancel")}</Button>
        <Button disabled={!canRemove} onClick={removeMods}>
          {t("Remove Duplicates")}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}

interface ISegmentProps {
  modName: string;
  entries: string[];
  checked: string[];
  onSetCheckbox: (modId: string) => void;
  openDuplicateLocation: (modId: string) => void;
  getModInfo: (modId: string) => string;
}

function DuplicateSegment(props: ISegmentProps) {
  const { modName, entries, checked, onSetCheckbox, openDuplicateLocation, getModInfo } = props;
  const [modData, setModData] = React.useState({});
  const onChange = React.useCallback(
    (evt) => {
      const modId: string = evt.target.value;
      onSetCheckbox(modId);
    },
    [onSetCheckbox],
  );
  const onOpenFolder = React.useCallback(
    (evt) => {
      const modId = evt.target.getAttribute("data-id");
      openDuplicateLocation(modId);
    },
    [openDuplicateLocation],
  );
  React.useEffect(() => {
    const data = entries.reduce((accum, iter) => {
      accum[iter] = getModInfo(iter);
      return accum;
    }, {});
    setModData(data);
    return () => {
      setModData({});
    };
  }, [entries]);
  return (
    <div>
      <h5>{modName}</h5>
      {entries.map((modId, idx) => (
        <div key={modId + idx}>
          <a data-id={modId} onClick={onOpenFolder}>
            {modId}
          </a>
          <Checkbox key={modId} checked={checked.includes(modId)} value={modId} onChange={onChange}>
            {modData[modId]}
          </Checkbox>
        </div>
      ))}
    </div>
  );
}
