/*
 * This program source code file is part of KiCad Web GUI (GPLv3+).
 *
 * Embind Bridge v1 — clean C++ interface between KiCad 10.0.8 engine
 * (GAL WebGL2 canvas, TOOL_MANAGER, PROPERTY_MANAGER, APPEARANCE_CONTROLS,
 * SCH_COMMIT / BOARD_COMMIT) and the standalone React/TypeScript Web GUI.
 *
 * Licensed under the GNU General Public License version 3 or later.
 */

#ifndef KICAD_WEB_BRIDGE_H
#define KICAD_WEB_BRIDGE_H

#include <cstdint>
#include <functional>
#include <string>
#include <vector>

#ifdef __EMSCRIPTEN__
#include <emscripten/val.h>
#endif

class EDA_DRAW_FRAME;
class SCH_EDIT_FRAME;
class PCB_EDIT_FRAME;
class BOARD_COMMIT;
class SCH_COMMIT;
class INSPECTABLE;
class PROPERTY_BASE;

namespace kicad_web
{

constexpr int BRIDGE_PROTOCOL_VERSION = 1;
constexpr const char* WORK_ROOT = "/work/";

/**
 * KiCadBridgeV1 implements the exact WasmBridgeModule v1 contract expected by
 * @kicad-web-gui/engine-wasm (WasmEngineAdapter).
 */
class KiCadBridgeV1
{
public:
    KiCadBridgeV1();
    ~KiCadBridgeV1();

    int GetBridgeVersion() const { return BRIDGE_PROTOCOL_VERSION; }

#ifdef __EMSCRIPTEN__
    void SetEventHandler( emscripten::val aHandler );
    void WriteFile( const std::string& aRelPath, const emscripten::val& aUint8Array );
    emscripten::val ReadFile( const std::string& aRelPath ) const;
    emscripten::val ScreenToWorldMm( double aViewportX, double aViewportY ) const;
#endif

    void WriteFileBytes( const std::string& aRelPath, const std::vector<uint8_t>& aBytes );
    bool ReadFileBytes( const std::string& aRelPath, std::vector<uint8_t>& aOut ) const;
    void DeleteFile( const std::string& aRelPath );

    // Lifecycle & chrome control
    bool OpenDocument( const std::string& aEntryPath,
                       const std::string& aKind,
                       const std::string& aProjectManifestPath = "" );
    void CloseDocument();
    bool IsBusy() const;
    void SetChromeVisible( bool aVisible );

    // Viewport & grid
    void AttachCanvas( const std::string& aCanvasId, int aWidth, int aHeight, double aDpr );
    void ResizeViewport( int aWidth, int aHeight, double aDpr );
    void ZoomBy( double aFactor );
    void ZoomFit();
    void SetGrid( bool aVisible, double aStepMm );
    std::string GetStatusJson() const;

    // Schematic hierarchy (globally unique instance paths — no "/" collisions)
    std::string GetSheetTreeJson() const;
    bool EnterSheet( const std::string& aInstancePath );

    // Selection & contextual properties (PROPERTY_MANAGER + SCH_COMMIT/BOARD_COMMIT)
    void Select( const std::string& aIdsJson );
    std::string GetOutlineJson() const;
    std::string GetPropertiesJson( const std::string& aPreferredTarget = "" ) const;
    bool SetPropertyJson( const std::string& aFieldId,
                          const std::string& aValueJson,
                          const std::string& aTarget = "" );
    std::string GetToolParamsJson() const;
    bool SetToolParamJson( const std::string& aFieldId, const std::string& aValueJson );

    // Appearance (4 editor modes: sch, pcb, sym, fp)
    std::string GetAppearanceJson() const;
    void SetLayerVisible( const std::string& aLayerId, bool aVisible );
    void SetActiveLayer( const std::string& aLayerId );
    void SetInactiveLayerMode( const std::string& aMode );
    void SetObjectVisible( const std::string& aObjectId, bool aVisible );
    void SetObjectOpacity( const std::string& aObjectId, int aOpacity );
    void SetNetAppearanceJson( const std::string& aNetName, const std::string& aPatchJson );

    // Tools & library placement (TOOL_MANAGER)
    std::string GetAvailableToolsJson() const;
    void SetTool( const std::string& aToolId );
    void CancelTool();
    bool RunAction( const std::string& aActionId );
    bool PlaceSymbolJson( const std::string& aPayloadJson, double aXMm, double aYMm, bool aHasPos );
    bool PlaceFootprintJson( const std::string& aPayloadJson, double aXMm, double aYMm, bool aHasPos );

    // Nets, ERC/DRC & export
    std::string GetNetsJson() const;
    void HighlightNet( const std::string& aNetName, bool aClear );
    std::string RunERCJson();
    std::string RunDRCJson();
    std::string GetMarkersJson() const;
    void FocusMarker( const std::string& aMarkerId );
    std::string ExportNetlist() const;

    // History & save
    bool IsDirty() const;
    bool CanUndo() const;
    bool CanRedo() const;
    bool Undo();
    bool Redo();
    std::string SaveModifiedPathsJson();

    // Interactive 3D PCB layout (BOARD_COMMIT)
    std::string GetPcb3dSceneJson() const;
    bool MoveItemsJson( const std::string& aMovesJson );
    bool TransformFootprintsJson( const std::string& aOpsJson );
    bool AlignFootprintsJson( const std::string& aParamsJson );
    bool SetModelTransformJson( const std::string& aUpdateJson );

    // Push event helper invoked by KiCad listeners
    void EmitEvent( const std::string& aEventName, const std::string& aPayloadJson ) const;

private:
    std::string SanitizeWorkPath( const std::string& aRelPath ) const;
    EDA_DRAW_FRAME* ActiveDrawFrame() const;
    SCH_EDIT_FRAME* ActiveSchFrame() const;
    PCB_EDIT_FRAME* ActivePcbFrame() const;
    void HookListeners();
    void UnhookListeners();

    std::string m_kind;
    std::string m_entryPath;
    std::string m_canvasId;
    bool m_busy = false;
    bool m_chromeVisible = false;
    std::vector<std::string> m_knownFiles;

#ifdef __EMSCRIPTEN__
    emscripten::val m_eventHandler = emscripten::val::null();
#endif
};

} // namespace kicad_web

#endif // KICAD_WEB_BRIDGE_H
