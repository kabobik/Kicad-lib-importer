/*
 * This program source code file is part of KiCad Web GUI (GPLv3+).
 *
 * Shared C++20 Component Placement & Netlist Sync bridge helpers for KiCad
 * WebAssembly editors (PCB_EDIT_FRAME and SCH_EDIT_FRAME).
 *
 * Licensed under the GNU General Public License version 3 or later.
 */

#ifndef KICAD_WEB_PLACEMENT_SYNC_H
#define KICAD_WEB_PLACEMENT_SYNC_H

#include <algorithm>
#include <cctype>
#include <cmath>
#include <functional>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>
#include <wx/intl.h>
#include <wx/string.h>
#include <wx/weakref.h>

#include <base_units.h>
#include <eda_item.h>
#include <kiid.h>
#include <layer_ids.h>
#include <lib_id.h>
#include <reporter.h>
#include <richio.h>
#include <template_fieldnames.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <view/view.h>
#include <view/view_controls.h>

#ifdef KICAD_WEB_ENABLE_PCB
#include <board.h>
#include <board_commit.h>
#include <footprint.h>
#include <kicad_clipboard.h>
#include <lset.h>
#include <netlist_reader/board_netlist_updater.h>
#include <netlist_reader/netlist_reader.h>
#include <netlist_reader/pcb_netlist.h>
#include <pad.h>
#include <pcb_draw_panel_gal.h>
#include <pcb_edit_frame.h>
#include <pcb_field.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <pcbnew_settings.h>
#include <tools/pcb_actions.h>
#include <tools/pcb_selection.h>
#include <tools/pcb_selection_tool.h>
#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH
#include <advanced_config.h>
#include <connection_graph.h>
#include <eeschema_settings.h>
#include <lib_symbol.h>
#include <netlist_exporters/netlist_exporter_kicad.h>
#include <sch_commit.h>
#include <sch_draw_panel.h>
#include <sch_edit_frame.h>
#include <sch_field.h>
#include <sch_io/kicad_sexpr/sch_io_kicad_sexpr.h>
#include <sch_io/kicad_sexpr/sch_io_kicad_sexpr_parser.h>
#include <sch_screen.h>
#include <sch_sheet.h>
#include <sch_sheet_path.h>
#include <sch_symbol.h>
#include <schematic.h>
#include <symbol.h>
#include <symbol_library_common.h>
#include <tools/sch_actions.h>
#include <tools/sch_selection_tool.h>
#endif // KICAD_WEB_ENABLE_SCH

namespace kicad_web_placement_sync
{

using json = nlohmann::json;

inline std::string ToUtf8( const wxString& aStr )
{
    const wxScopedCharBuffer buf = aStr.ToUTF8();
    return buf ? std::string( buf.data(), buf.length() ) : std::string();
}

inline std::string TrimCopy( const std::string& aStr )
{
    size_t start = 0;
    while( start < aStr.size() && std::isspace( static_cast<unsigned char>( aStr[start] ) ) )
        ++start;

    size_t end = aStr.size();
    while( end > start && std::isspace( static_cast<unsigned char>( aStr[end - 1] ) ) )
        --end;

    return aStr.substr( start, end - start );
}

inline bool StartsWithToken( const std::string& aStr, const std::string& aPrefix )
{
    size_t pos = 0;
    while( pos < aStr.size() && std::isspace( static_cast<unsigned char>( aStr[pos] ) ) )
        ++pos;

    return aStr.compare( pos, aPrefix.size(), aPrefix ) == 0;
}

inline bool ParseOptionalPositionMm( const std::string& aPositionJson,
                                     const EDA_IU_SCALE& aScale,
                                     bool* aOutHasPos,
                                     VECTOR2I* aOutPosIU,
                                     std::string* aOutError,
                                     bool* aOutInteractive = nullptr )
{
    if( aOutHasPos )
        *aOutHasPos = false;
    if( aOutPosIU )
        *aOutPosIU = VECTOR2I( 0, 0 );
    if( aOutInteractive )
        *aOutInteractive = false;

    const std::string trimmed = TrimCopy( aPositionJson );
    if( trimmed.empty() )
    {
        if( aOutInteractive )
            *aOutInteractive = true;
        return true;
    }

    const json pos = json::parse( trimmed, nullptr, /*allow_exceptions*/ false );
    if( pos.is_discarded() || !pos.is_object() )
    {
        if( aOutError )
            *aOutError = "invalid positionJson";
        return false;
    }

    if( pos.empty() )
    {
        if( aOutInteractive )
            *aOutInteractive = true;
        return true;
    }

    const bool interactive =
        pos.contains( "interactive" ) && pos["interactive"].is_boolean()
            ? pos["interactive"].get<bool>()
            : false;
    if( aOutInteractive )
        *aOutInteractive = interactive;

    if( !pos.contains( "x" ) && !pos.contains( "y" ) && interactive )
        return true;

    if( !pos.contains( "x" ) || !pos.contains( "y" ) || !pos["x"].is_number() || !pos["y"].is_number() )
    {
        if( aOutError )
            *aOutError = "positionJson requires numeric x and y";
        return false;
    }

    const double x = pos["x"].get<double>();
    const double y = pos["y"].get<double>();
    if( !std::isfinite( x ) || !std::isfinite( y ) )
    {
        if( aOutError )
            *aOutError = "positionJson coordinates must be finite";
        return false;
    }

    if( aOutHasPos )
        *aOutHasPos = true;
    if( aOutPosIU )
        *aOutPosIU = VECTOR2I( aScale.mmToIU( x ), aScale.mmToIU( y ) );

    return true;
}

class CapturingReporter : public REPORTER
{
public:
    std::vector<std::string> errors;
    std::vector<std::string> warnings;
    std::vector<std::string> actions;

    REPORTER& Report( const wxString& aText, SEVERITY aSeverity = RPT_SEVERITY_UNDEFINED ) override
    {
        REPORTER::Report( aText, aSeverity );

        const std::string msg = TrimCopy( ToUtf8( aText ) );
        if( msg.empty() )
            return *this;

        if( aSeverity == RPT_SEVERITY_ERROR )
            errors.push_back( msg );
        else if( aSeverity == RPT_SEVERITY_WARNING )
            warnings.push_back( msg );
        else if( aSeverity == RPT_SEVERITY_ACTION )
            actions.push_back( msg );

        return *this;
    }
};

#ifdef KICAD_WEB_ENABLE_PCB

inline std::string WrapInBoardEnvelope( BOARD& aBoard, const std::string& aItemSexpr )
{
    std::string s = "(kicad_pcb (version " + std::to_string( SEXPR_BOARD_FILE_VERSION )
                    + ") (generator \"kicad_web_gui\") (layers";

    auto emit = [&]( PCB_LAYER_ID aId )
    {
        const char* type = IsCopperLayer( aId ) ? LAYER::ShowType( aBoard.GetLayerType( aId ) )
                                                : "user";

        s += " (" + std::to_string( static_cast<int>( aId ) ) + " \""
             + std::string( LSET::Name( aId ).utf8_str() ) + "\" " + type + ")";
    };

    for( PCB_LAYER_ID id : aBoard.GetEnabledLayers().CuStack() )
        emit( id );

    for( PCB_LAYER_ID id : aBoard.GetEnabledLayers().TechAndUserUIOrder() )
        emit( id );

    s += ") " + aItemSexpr + ")";
    return s;
}

inline std::unique_ptr<FOOTPRINT> ParseAndPrepareFootprint( PCB_EDIT_FRAME* aFrame,
                                                            const std::string& aPayloadJson,
                                                            const std::string& aPositionJson,
                                                            bool* aOutHasPos,
                                                            VECTOR2I* aOutPosIU,
                                                            std::string* aOutError,
                                                            bool* aOutInteractive = nullptr )
{
    if( aOutHasPos )
        *aOutHasPos = false;
    if( aOutPosIU )
        *aOutPosIU = VECTOR2I( 0, 0 );
    if( aOutInteractive )
        *aOutInteractive = false;

    if( !aFrame || !aFrame->GetBoard() )
    {
        if( aOutError )
            *aOutError = "no board frame";
        return nullptr;
    }

    const json payload = json::parse( aPayloadJson, nullptr, /*allow_exceptions*/ false );
    if( payload.is_discarded() || !payload.is_object() )
    {
        if( aOutError )
            *aOutError = "invalid payloadJson";
        return nullptr;
    }

    if( !ParseOptionalPositionMm( aPositionJson, pcbIUScale, aOutHasPos, aOutPosIU, aOutError,
                                  aOutInteractive ) )
        return nullptr;

    const std::string name = ( payload.contains( "name" ) && payload["name"].is_string() )
                             ? payload["name"].get<std::string>()
                             : std::string();
    std::string refPrefix = ( payload.contains( "refPrefix" ) && payload["refPrefix"].is_string() )
                            ? TrimCopy( payload["refPrefix"].get<std::string>() )
                            : std::string();
    const std::string footprintLibId =
        ( payload.contains( "footprintLibId" ) && payload["footprintLibId"].is_string() )
            ? TrimCopy( payload["footprintLibId"].get<std::string>() )
            : std::string();
    const std::string footprintData =
        ( payload.contains( "footprintData" ) && payload["footprintData"].is_string() )
            ? payload["footprintData"].get<std::string>()
            : std::string();

    BOARD* board = aFrame->GetBoard();
    std::unique_ptr<FOOTPRINT> fp;

    if( !TrimCopy( footprintData ).empty() )
    {
        if( !StartsWithToken( footprintData, "(footprint" )
            && !StartsWithToken( footprintData, "(module" )
            && !StartsWithToken( footprintData, "(kicad_pcb" ) )
        {
            if( aOutError )
                *aOutError = "unsupported footprintData format";
            return nullptr;
        }

        const std::string blob = StartsWithToken( footprintData, "(kicad_pcb" )
                                 ? footprintData
                                 : WrapInBoardEnvelope( *board, footprintData );

        CLIPBOARD_IO io;
        io.SetBoard( board );

        std::unique_ptr<BOARD_ITEM> parsed;
        try
        {
            parsed.reset( io.PCB_IO_KICAD_SEXPR::Parse(
                wxString::FromUTF8( blob.c_str(), blob.size() ) ) );
        }
        catch( const IO_ERROR& e )
        {
            if( aOutError )
                *aOutError = ToUtf8( e.What() );
            return nullptr;
        }
        catch( ... )
        {
            if( aOutError )
                *aOutError = "footprint parse error";
            return nullptr;
        }

        if( !parsed )
        {
            if( aOutError )
                *aOutError = "footprint parse returned null";
            return nullptr;
        }

        if( parsed->Type() == PCB_T )
        {
            BOARD* clip = static_cast<BOARD*>( parsed.get() );
            clip->MapNets( board );

            FOOTPRINT* found = clip->Footprints().empty() ? nullptr : clip->Footprints().front();
            if( !found )
            {
                if( aOutError )
                    *aOutError = "no footprint in parsed board";
                return nullptr;
            }

            clip->Remove( found );
            found->SetParent( board );
            found->SetParentGroup( nullptr );
            found->ResolveComponentClassNames( board, found->GetTransientComponentClassNames() );
            found->ClearTransientComponentClassNames();
            fp.reset( found );
        }
        else if( parsed->Type() == PCB_FOOTPRINT_T )
        {
            fp.reset( static_cast<FOOTPRINT*>( parsed.release() ) );
        }
        else
        {
            if( aOutError )
                *aOutError = "parsed item is not a footprint";
            return nullptr;
        }
    }
    else if( !footprintLibId.empty() )
    {
        LIB_ID fpid;
        if( fpid.Parse( wxString::FromUTF8( footprintLibId.c_str(), footprintLibId.size() ) ) < 0 )
        {
            try
            {
                fp.reset( aFrame->LoadFootprint( fpid ) );
            }
            catch( const IO_ERROR& e )
            {
                if( aOutError )
                    *aOutError = ToUtf8( e.What() );
                return nullptr;
            }
            catch( ... )
            {
                if( aOutError )
                    *aOutError = "failed to load footprint from library";
                return nullptr;
            }
        }
    }

    if( !fp )
    {
        if( aOutError )
            *aOutError = "footprintData or valid footprintLibId required";
        return nullptr;
    }

    const_cast<KIID&>( fp->m_Uuid ) = KIID();
    fp->RunOnChildren( []( BOARD_ITEM* aChild ) { const_cast<KIID&>( aChild->m_Uuid ) = KIID(); },
                       RECURSE_MODE::RECURSE );
    fp->SetParent( board );
    fp->SetParentGroup( nullptr );
    fp->SetPath( KIID_PATH() );

    for( PAD* pad : fp->Pads() )
        pad->SetNetCode( 0 );

    if( fp->IsFlipped() )
    {
        PCBNEW_SETTINGS* settings = aFrame->GetPcbNewSettings();
        fp->Flip( fp->GetPosition(),
                  settings ? settings->m_FlipDirection : FLIP_DIRECTION::LEFT_RIGHT );
    }

    if( !footprintLibId.empty() )
    {
        LIB_ID fpid;
        if( fpid.Parse( wxString::FromUTF8( footprintLibId.c_str(), footprintLibId.size() ) ) < 0 )
            fp->SetFPID( fpid );
    }

    std::string requestedRef;
    if( payload.contains( "fields" ) && payload["fields"].is_object() )
    {
        const json& fields = payload["fields"];
        if( fields.contains( "Reference" ) && fields["Reference"].is_string() )
            requestedRef = TrimCopy( fields["Reference"].get<std::string>() );
    }

    const std::string existingRef = TrimCopy( ToUtf8( fp->GetReference() ) );
    const std::string candRef = !requestedRef.empty() ? requestedRef : existingRef;

    auto isTemplateRef = [&]( const std::string& aRef ) -> bool
    {
        if( aRef.empty() )
            return true;
        if( aRef.back() == '?' )
            return true;
        if( aRef.size() >= 2 && aRef.compare( aRef.size() - 2, 2, "**" ) == 0 )
            return true;
        if( !refPrefix.empty() && aRef == refPrefix )
            return true;
        return false;
    };

    wxString finalRef;
    if( isTemplateRef( candRef ) )
    {
        if( refPrefix.empty() )
        {
            std::string derived = candRef;
            while( !derived.empty() && ( derived.back() == '?' || derived.back() == '*' ) )
                derived.pop_back();
            refPrefix = ( !derived.empty() && derived != "REF" ) ? derived : std::string( "U" );
        }

        const wxString prefixWx = wxString::FromUTF8( refPrefix.c_str(), refPrefix.size() );
        int idx = 1;
        for( ;; )
        {
            const wxString candidate = prefixWx + wxString::Format( wxT( "%d" ), idx );
            if( board->FindFootprintByReference( candidate ) == nullptr )
            {
                finalRef = candidate;
                break;
            }
            ++idx;
        }
    }
    else
    {
        finalRef = wxString::FromUTF8( candRef.c_str(), candRef.size() );
    }

    fp->SetReference( finalRef );

    if( !name.empty() )
    {
        fp->SetValue( wxString::FromUTF8( name.c_str(), name.size() ) );
    }
    else if( payload.contains( "fields" ) && payload["fields"].is_object()
             && payload["fields"].contains( "Value" ) && payload["fields"]["Value"].is_string() )
    {
        const std::string valField = payload["fields"]["Value"].get<std::string>();
        if( !valField.empty() )
            fp->SetValue( wxString::FromUTF8( valField.c_str(), valField.size() ) );
    }

    if( payload.contains( "fields" ) && payload["fields"].is_object() )
    {
        for( const auto& [key, val] : payload["fields"].items() )
        {
            if( key.empty() || key == "Reference" || key == "Value" || key == "Footprint" )
                continue;

            std::string valStr;
            if( val.is_string() )
                valStr = val.get<std::string>();
            else if( !val.is_null() )
                valStr = val.dump();

            const wxString keyWx = wxString::FromUTF8( key.c_str(), key.size() );
            const wxString valWx = wxString::FromUTF8( valStr.c_str(), valStr.size() );

            if( key == "Datasheet" || key == "Description" )
            {
                const FIELD_T fieldType = ( key == "Datasheet" ) ? FIELD_T::DATASHEET
                                                                 : FIELD_T::DESCRIPTION;
                const bool isNew =
                    ( const_cast<const FOOTPRINT*>( fp.get() )->GetField( fieldType ) == nullptr );
                if( isNew && valStr.empty() )
                    continue;

                PCB_FIELD* f = fp->GetField( fieldType );
                if( f )
                {
                    if( isNew )
                    {
                        f->SetVisible( false );
                        f->SetLayer( fp->GetLayer() == F_Cu ? F_Fab : B_Fab );
                        f->SetPosition( fp->GetPosition() );
                        f->StyleFromSettings( aFrame->GetDesignSettings(), true );
                    }
                    f->SetText( valWx );
                }
            }
            else if( fp->HasField( keyWx ) )
            {
                if( PCB_FIELD* f = fp->GetField( keyWx ) )
                    f->SetText( valWx );
            }
            else if( !valStr.empty() )
            {
                PCB_FIELD* f = new PCB_FIELD( fp.get(), FIELD_T::USER, keyWx );
                fp->Add( f );
                f->SetText( valWx );
                f->SetVisible( false );
                f->SetLayer( fp->GetLayer() == F_Cu ? F_Fab : B_Fab );
                f->SetPosition( fp->GetPosition() );
                f->StyleFromSettings( aFrame->GetDesignSettings(), true );
            }
        }
    }

    return fp;
}

inline bool CommitPlacedFootprint( PCB_EDIT_FRAME* aFrame,
                                   std::unique_ptr<FOOTPRINT>& aFp,
                                   const VECTOR2I& aPosIU,
                                   std::string* aOutId,
                                   std::string* aOutRef )
{
    if( !aFrame || !aFrame->GetBoard() || !aFp )
        return false;

    FOOTPRINT* fp = aFp.release();
    fp->SetPosition( aPosIU );

    BOARD_COMMIT commit( aFrame );
    commit.Add( fp );
    commit.Push( wxT( "Place Footprint" ) );

    if( TOOL_MANAGER* tm = aFrame->GetToolManager() )
    {
        tm->RunAction( ACTIONS::selectionClear );
        EDA_ITEMS toSel{ fp };
        tm->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &toSel );
    }

    if( auto* canvas = aFrame->GetCanvas() )
        canvas->ForceRefresh();
    aFrame->Refresh();

    if( aOutId )
        *aOutId = ToUtf8( fp->m_Uuid.AsString() );
    if( aOutRef )
        *aOutRef = ToUtf8( fp->GetReference() );

    return true;
}

inline bool RunInteractiveFootprintPlacement( PCB_EDIT_FRAME* aFrame,
                                              std::unique_ptr<FOOTPRINT>& aFp,
                                              bool aHasPos,
                                              const VECTOR2I& aPosIU,
                                              std::string* aOutId,
                                              std::string* aOutRef )
{
    if( !aFrame || !aFrame->GetBoard() || !aFp )
        return false;

    TOOL_MANAGER* tm = aFrame->GetToolManager();
    PCB_DRAW_PANEL_GAL* canvas = aFrame->GetCanvas();
    KIGFX::VIEW* view = canvas ? canvas->GetView() : ( tm ? tm->GetView() : nullptr );
    KIGFX::VIEW_CONTROLS* vc = canvas ? canvas->GetViewControls() : nullptr;
    PCB_SELECTION_TOOL* selTool = tm ? tm->GetTool<PCB_SELECTION_TOOL>() : nullptr;

    if( !tm || !vc || !selTool )
        return false;

    tm->RunAction( ACTIONS::cancelInteractive );
    tm->RunAction( ACTIONS::cancelInteractive );
    tm->RunAction( ACTIONS::selectionClear );

    const VECTOR2I startPos = aHasPos ? aPosIU
                                      : ( view ? VECTOR2I( view->GetCenter() ) : VECTOR2I( 0, 0 ) );

    FOOTPRINT* fp = aFp.release();
    fp->SetPosition( startPos );

    BOARD_COMMIT commit( aFrame );
    EDA_ITEMS toSel{ fp };
    tm->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &toSel );
    commit.Add( fp );

    PCB_SELECTION& selection = selTool->GetSelection();
    selection.SetReferencePoint( startPos );
    vc->SetCursorPosition( VECTOR2D( startPos ), false );
    tm->ProcessEvent( EVENTS::SelectedEvent );

    if( canvas )
        canvas->ForceRefresh();

    wxWeakRef<PCB_EDIT_FRAME> weakFrame( aFrame );
    aFrame->CallAfter( [weakFrame]()
    {
        if( PCB_EDIT_FRAME* f = weakFrame.get() )
        {
            if( auto* c = f->GetCanvas() )
                c->ForceRefresh();
        }
    } );

    if( tm->RunSynchronousAction( PCB_ACTIONS::move, &commit ) )
    {
        commit.Push( wxT( "Place Footprint" ) );
        if( canvas )
            canvas->ForceRefresh();
        aFrame->Refresh();

        if( aOutId )
            *aOutId = ToUtf8( fp->m_Uuid.AsString() );
        if( aOutRef )
            *aOutRef = ToUtf8( fp->GetReference() );

        return true;
    }

    commit.Revert();
    if( canvas )
        canvas->ForceRefresh();
    aFrame->Refresh();
    return false;
}

inline std::string UpdateBoardFromNetlist( PCB_EDIT_FRAME* aFrame,
                                           const std::string& aNetlistSexpr,
                                           bool* aOutChanged )
{
    if( aOutChanged )
        *aOutChanged = false;

    if( !aFrame || !aFrame->GetBoard() || !aFrame->GetToolManager() )
    {
        return json{
            { "ok", false },
            { "changed", false },
            { "error", "no board frame" },
            { "summary", "no board frame" },
            { "warnings", json::array() },
        }.dump();
    }

    if( TrimCopy( aNetlistSexpr ).empty() )
    {
        return json{
            { "ok", false },
            { "changed", false },
            { "error", "empty netlist" },
            { "summary", "empty netlist" },
            { "warnings", json::array() },
        }.dump();
    }

    BOARD* board = aFrame->GetBoard();
    TOOL_MANAGER* tm = aFrame->GetToolManager();

    tm->DeactivateTool();
    tm->RunAction( ACTIONS::selectionClear );

    try
    {
        NETLIST netlist;
        auto* lineReader = new STRING_LINE_READER( aNetlistSexpr, _( "Eeschema netlist" ) );
        KICAD_NETLIST_READER netlistReader( lineReader, &netlist );
        netlistReader.LoadNetlist();

        CapturingReporter reporter;
        BOARD_NETLIST_UPDATER updater( aFrame, board );
        updater.SetReporter( &reporter );
        updater.SetIsDryRun( false );
        updater.SetLookupByTimestamp( false );
        updater.SetReplaceFootprints( true );
        updater.SetUpdateFields( true );
        updater.SetDeleteUnusedFootprints( false );
        updater.UpdateNetlist( netlist );

        bool runDrag = false;
        aFrame->OnNetlistChanged( updater, &runDrag );

        const size_t addedCount = updater.GetAddedFootprints().size();
        const size_t actionCount = reporter.actions.size();
        const size_t errorCount = reporter.errors.size();
        const size_t warningCount = reporter.warnings.size();
        const bool ok = ( errorCount == 0 ) || ( addedCount > 0 || actionCount > 0 );
        const bool changed = ( addedCount > 0 || actionCount > 0 );

        if( aOutChanged )
            *aOutChanged = changed;

        json warningsJson = json::array();
        for( const std::string& e : reporter.errors )
            warningsJson.push_back( e );
        for( const std::string& w : reporter.warnings )
            warningsJson.push_back( w );

        std::string summary = std::to_string( addedCount ) + " added, "
                            + std::to_string( actionCount ) + " actions, "
                            + std::to_string( warningCount ) + " warnings, "
                            + std::to_string( errorCount ) + " errors";
        if( errorCount > 0 )
            summary += ": " + reporter.errors.front();

        json out = {
            { "ok", ok },
            { "changed", changed },
            { "summary", summary },
            { "warnings", std::move( warningsJson ) },
            { "addedCount", addedCount },
            { "actionCount", actionCount },
            { "warningCount", warningCount },
            { "errorCount", errorCount },
        };
        if( !ok && errorCount > 0 )
            out["error"] = reporter.errors.front();

        return out.dump();
    }
    catch( const IO_ERROR& e )
    {
        if( aOutChanged )
            *aOutChanged = false;
        const std::string err = ToUtf8( e.What() );
        return json{
            { "ok", false },
            { "changed", false },
            { "error", err },
            { "summary", err },
            { "warnings", json::array() },
        }.dump();
    }
    catch( ... )
    {
        if( aOutChanged )
            *aOutChanged = false;
        return json{
            { "ok", false },
            { "changed", false },
            { "error", "Failed to update board from netlist" },
            { "summary", "Failed to update board from netlist" },
            { "warnings", json::array() },
        }.dump();
    }
}

#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH

inline std::unique_ptr<SCH_SYMBOL> ParseAndPrepareSymbol( SCH_EDIT_FRAME* aFrame,
                                                          const std::string& aPayloadJson,
                                                          const std::string& aPositionJson,
                                                          bool* aOutHasPos,
                                                          VECTOR2I* aOutPosIU,
                                                          std::string* aOutError,
                                                          bool* aOutInteractive = nullptr )
{
    if( aOutHasPos )
        *aOutHasPos = false;
    if( aOutPosIU )
        *aOutPosIU = VECTOR2I( 0, 0 );
    if( aOutInteractive )
        *aOutInteractive = false;

    if( !aFrame || !aFrame->GetScreen() || !aFrame->GetToolManager() )
    {
        if( aOutError )
            *aOutError = "no schematic frame";
        return nullptr;
    }

    const json payload = json::parse( aPayloadJson, nullptr, /*allow_exceptions*/ false );
    if( payload.is_discarded() || !payload.is_object() )
    {
        if( aOutError )
            *aOutError = "invalid payloadJson";
        return nullptr;
    }

    if( !ParseOptionalPositionMm( aPositionJson, schIUScale, aOutHasPos, aOutPosIU, aOutError,
                                  aOutInteractive ) )
        return nullptr;

    const bool hasPos = aOutHasPos ? *aOutHasPos : false;
    const VECTOR2I posIU = aOutPosIU ? *aOutPosIU : VECTOR2I( 0, 0 );
    const VECTOR2I initialPosIU = hasPos ? posIU : VECTOR2I( 0, 0 );

    const std::string name = ( payload.contains( "name" ) && payload["name"].is_string() )
                             ? payload["name"].get<std::string>()
                             : std::string();
    std::string refPrefix = ( payload.contains( "refPrefix" ) && payload["refPrefix"].is_string() )
                            ? TrimCopy( payload["refPrefix"].get<std::string>() )
                            : std::string();
    const std::string symbolLibId =
        ( payload.contains( "symbolLibId" ) && payload["symbolLibId"].is_string() )
            ? TrimCopy( payload["symbolLibId"].get<std::string>() )
            : std::string();
    const std::string footprintLibId =
        ( payload.contains( "footprintLibId" ) && payload["footprintLibId"].is_string() )
            ? TrimCopy( payload["footprintLibId"].get<std::string>() )
            : std::string();
    const std::string symbolData =
        ( payload.contains( "symbolData" ) && payload["symbolData"].is_string() )
            ? payload["symbolData"].get<std::string>()
            : std::string();

    if( TrimCopy( symbolData ).empty() )
    {
        if( aOutError )
            *aOutError = "empty symbolData";
        return nullptr;
    }

    std::string bareSymItemName = symbolLibId;
    if( const size_t colon = bareSymItemName.rfind( ':' ); colon != std::string::npos )
        bareSymItemName = bareSymItemName.substr( colon + 1 );
    if( bareSymItemName.empty() )
        bareSymItemName = name;

    const wxString wantItemWx = wxString::FromUTF8( bareSymItemName.c_str(), bareSymItemName.size() );
    const wxString wantNameWx = wxString::FromUTF8( name.c_str(), name.size() );

    auto buildLibId = [&]( const LIB_SYMBOL* aLibSym ) -> LIB_ID
    {
        LIB_ID libId;
        bool parsedOk = false;
        if( !symbolLibId.empty() )
            parsedOk = ( libId.Parse( wxString::FromUTF8( symbolLibId.c_str(), symbolLibId.size() ) ) < 0 );

        if( !parsedOk && aLibSym )
        {
            libId.clear();
            if( libId.SetLibItemName( aLibSym->GetName() ) >= 0 )
                libId = LIB_ID( wxEmptyString, aLibSym->GetName() );
        }
        return libId;
    };

    std::unique_ptr<SCH_SYMBOL> sym;

    if( StartsWithToken( symbolData, "(kicad_symbol_lib" ) )
    {
        struct LibMapGuard
        {
            LIB_SYMBOL_MAP& m;
            ~LibMapGuard()
            {
                for( auto& [k, v] : m )
                    delete v;
            }
        };

        LIB_SYMBOL_MAP libMap;
        LibMapGuard guard{ libMap };

        try
        {
            STRING_LINE_READER reader( symbolData, wxT( "import-symbol" ) );
            SCH_IO_KICAD_SEXPR_PARSER parser( &reader );
            parser.ParseLib( libMap );
        }
        catch( const IO_ERROR& e )
        {
            if( aOutError )
                *aOutError = ToUtf8( e.What() );
            return nullptr;
        }
        catch( ... )
        {
            if( aOutError )
                *aOutError = "symbol library parse error";
            return nullptr;
        }

        if( libMap.empty() )
        {
            if( aOutError )
                *aOutError = "no symbols found in kicad_symbol_lib";
            return nullptr;
        }

        for( auto& [symKey, symPtr] : libMap )
        {
            (void) symKey;
            if( !symPtr || symPtr->GetParentName().IsEmpty() )
                continue;
            if( auto pit = libMap.find( symPtr->GetParentName() ); pit != libMap.end() && pit->second )
                symPtr->SetParent( pit->second );
        }

        LIB_SYMBOL* chosenLib = nullptr;
        if( !wantItemWx.IsEmpty() )
        {
            if( auto it = libMap.find( wantItemWx ); it != libMap.end() && it->second )
                chosenLib = it->second;
        }
        if( !chosenLib && !wantNameWx.IsEmpty() )
        {
            if( auto it = libMap.find( wantNameWx ); it != libMap.end() && it->second )
                chosenLib = it->second;
        }
        if( !chosenLib )
        {
            for( const auto& [k, v] : libMap )
            {
                if( v )
                {
                    chosenLib = v;
                    break;
                }
            }
        }

        if( !chosenLib )
        {
            if( aOutError )
                *aOutError = "no valid symbol in kicad_symbol_lib";
            return nullptr;
        }

        const LIB_ID libId = buildLibId( chosenLib );
        sym = std::make_unique<SCH_SYMBOL>( *chosenLib, libId, &aFrame->GetCurrentSheet(), 1,
                                            BODY_STYLE::BASE, initialPosIU, &aFrame->Schematic() );
    }
    else if( StartsWithToken( symbolData, "(symbol" ) )
    {
        struct LibVecGuard
        {
            std::vector<LIB_SYMBOL*> items;
            ~LibVecGuard()
            {
                for( LIB_SYMBOL* p : items )
                    delete p;
            }
        };

        LibVecGuard guard;
        try
        {
            std::string copy = symbolData;
            guard.items = SCH_IO_KICAD_SEXPR::ParseLibSymbols( copy, "import-symbol" );
        }
        catch( const IO_ERROR& e )
        {
            if( aOutError )
                *aOutError = ToUtf8( e.What() );
            return nullptr;
        }
        catch( ... )
        {
            if( aOutError )
                *aOutError = "symbol parse error";
            return nullptr;
        }

        if( guard.items.empty() )
        {
            if( aOutError )
                *aOutError = "no symbol parsed";
            return nullptr;
        }

        std::map<wxString, LIB_SYMBOL*> byName;
        for( LIB_SYMBOL* symPtr : guard.items )
        {
            if( symPtr )
                byName[symPtr->GetName()] = symPtr;
        }
        for( LIB_SYMBOL* symPtr : guard.items )
        {
            if( !symPtr || symPtr->GetParentName().IsEmpty() )
                continue;
            if( auto pit = byName.find( symPtr->GetParentName() ); pit != byName.end() && pit->second )
                symPtr->SetParent( pit->second );
        }

        LIB_SYMBOL* chosenLib = nullptr;
        for( LIB_SYMBOL* candidate : guard.items )
        {
            if( candidate && !wantItemWx.IsEmpty() && candidate->GetName() == wantItemWx )
            {
                chosenLib = candidate;
                break;
            }
        }
        if( !chosenLib && !wantNameWx.IsEmpty() )
        {
            for( LIB_SYMBOL* candidate : guard.items )
            {
                if( candidate && candidate->GetName() == wantNameWx )
                {
                    chosenLib = candidate;
                    break;
                }
            }
        }
        if( !chosenLib )
        {
            for( LIB_SYMBOL* candidate : guard.items )
            {
                if( candidate )
                {
                    chosenLib = candidate;
                    break;
                }
            }
        }

        if( !chosenLib )
        {
            if( aOutError )
                *aOutError = "no valid symbol parsed";
            return nullptr;
        }

        const LIB_ID libId = buildLibId( chosenLib );
        sym = std::make_unique<SCH_SYMBOL>( *chosenLib, libId, &aFrame->GetCurrentSheet(), 1,
                                            BODY_STYLE::BASE, initialPosIU, &aFrame->Schematic() );
    }
    else if( StartsWithToken( symbolData, "(kicad_sch" ) )
    {
        SCHEMATIC& sch = aFrame->Schematic();
        SCH_SHEET tempSheet;
        SCH_SCREEN* tempScreen = new SCH_SCREEN( &sch );
        tempSheet.SetScreen( tempScreen );

        try
        {
            STRING_LINE_READER reader( symbolData, wxT( "import-symbol" ) );
            SCH_IO_KICAD_SEXPR plugin;
            plugin.LoadContent( reader, &tempSheet );
        }
        catch( const IO_ERROR& e )
        {
            if( aOutError )
                *aOutError = ToUtf8( e.What() );
            return nullptr;
        }
        catch( ... )
        {
            if( aOutError )
                *aOutError = "schematic symbol parse error";
            return nullptr;
        }

        SCH_SYMBOL* found = nullptr;
        for( SCH_ITEM* item : tempScreen->Items().OfType( SCH_SYMBOL_T ) )
        {
            found = static_cast<SCH_SYMBOL*>( item );
            break;
        }

        if( !found )
        {
            if( aOutError )
                *aOutError = "no symbol in kicad_sch payload";
            return nullptr;
        }

        const wxString lookup = found->GetSchSymbolLibraryName();
        std::unique_ptr<LIB_SYMBOL> resolved;
        const auto& libs = aFrame->GetScreen()->GetLibSymbols();
        const auto& tlibs = tempScreen->GetLibSymbols();

        if( auto li = libs.find( lookup ); li != libs.end() && li->second )
            resolved = std::make_unique<LIB_SYMBOL>( *li->second );
        else if( auto ti = tlibs.find( lookup ); ti != tlibs.end() && ti->second )
            resolved = std::make_unique<LIB_SYMBOL>( *ti->second );

        tempScreen->Remove( found );
        sym.reset( found );

        if( !resolved )
        {
            if( aOutError )
                *aOutError = "symbol definition unavailable";
            return nullptr;
        }

        sym->SetLibSymbol( resolved.release() );
        sym->SetParent( &sch );
        if( hasPos )
            sym->SetPosition( posIU );
    }
    else
    {
        if( aOutError )
            *aOutError = "unsupported symbolData format";
        return nullptr;
    }

    const_cast<KIID&>( sym->m_Uuid ) = KIID();
    sym->ClearFlags();

    const SCH_SHEET_PATH* sheet = &aFrame->GetCurrentSheet();
    if( refPrefix.empty() )
        refPrefix = "U";

    wxString refText = wxString::FromUTF8( refPrefix.c_str(), refPrefix.size() ) + wxT( "?" );
    if( payload.contains( "fields" ) && payload["fields"].is_object() )
    {
        const json& fields = payload["fields"];
        if( fields.contains( "Reference" ) && fields["Reference"].is_string() )
        {
            const std::string customRef = TrimCopy( fields["Reference"].get<std::string>() );
            if( !customRef.empty() )
                refText = wxString::FromUTF8( customRef.c_str(), customRef.size() );
        }
    }
    sym->SetRef( sheet, refText );

    if( !name.empty() )
    {
        sym->SetValueFieldText( wxString::FromUTF8( name.c_str(), name.size() ), sheet );
    }
    else if( payload.contains( "fields" ) && payload["fields"].is_object()
             && payload["fields"].contains( "Value" ) && payload["fields"]["Value"].is_string() )
    {
        const std::string valField = payload["fields"]["Value"].get<std::string>();
        if( !valField.empty() )
            sym->SetValueFieldText( wxString::FromUTF8( valField.c_str(), valField.size() ), sheet );
    }

    if( !footprintLibId.empty() )
        sym->SetFootprintFieldText( wxString::FromUTF8( footprintLibId.c_str(), footprintLibId.size() ) );

    if( payload.contains( "fields" ) && payload["fields"].is_object() )
    {
        for( const auto& [key, val] : payload["fields"].items() )
        {
            if( key.empty() || key == "Reference" || key == "Value" || key == "Footprint" )
                continue;

            std::string valStr;
            if( val.is_string() )
                valStr = val.get<std::string>();
            else if( !val.is_null() )
                valStr = val.dump();

            const wxString keyWx = wxString::FromUTF8( key.c_str(), key.size() );
            const wxString valWx = wxString::FromUTF8( valStr.c_str(), valStr.size() );

            if( key == "Datasheet" || key == "Description" )
            {
                const FIELD_T fieldType = ( key == "Datasheet" ) ? FIELD_T::DATASHEET
                                                                 : FIELD_T::DESCRIPTION;
                if( valStr.empty() && const_cast<const SCH_SYMBOL*>( sym.get() )->GetField( fieldType ) == nullptr )
                    continue;
                if( SCH_FIELD* f = sym->GetField( fieldType ) )
                    f->SetText( valWx );
            }
            else if( SCH_FIELD* f = sym->GetField( keyWx ) )
            {
                f->SetText( valWx );
            }
            else if( !valStr.empty() )
            {
                SCH_FIELD nf( sym.get(), FIELD_T::USER, keyWx );
                nf.SetText( valWx );
                nf.SetVisible( false );
                nf.SetTextPos( sym->GetPosition() );
                sym->AddField( nf );
            }
        }
    }

    return sym;
}

inline bool CommitPlacedSymbol( SCH_EDIT_FRAME* aFrame,
                                std::unique_ptr<SCH_SYMBOL>& aSym,
                                std::string* aOutId,
                                std::string* aOutRef )
{
    if( !aFrame || !aFrame->GetScreen() || !aSym )
        return false;

    SCH_SYMBOL* sym = aSym.release();
    SCH_SCREEN* screen = aFrame->GetScreen();
    aFrame->AddToScreen( sym, screen );
    SCH_COMMIT commit( aFrame );
    commit.Added( sym, screen );
    commit.Push( _( "Place Symbol" ) );

    if( TOOL_MANAGER* tm = aFrame->GetToolManager() )
    {
        tm->RunAction( ACTIONS::selectionClear );
        EDA_ITEMS toSel{ sym };
        tm->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &toSel );
    }

    if( auto* canvas = aFrame->GetCanvas() )
        canvas->ForceRefresh();
    aFrame->Refresh();

    if( aOutId )
        *aOutId = ToUtf8( sym->m_Uuid.AsString() );
    if( aOutRef )
        *aOutRef = ToUtf8( sym->GetRef( &aFrame->GetCurrentSheet() ) );

    return true;
}

inline void RunInteractiveSymbolPlacement( SCH_EDIT_FRAME* aFrame,
                                           std::unique_ptr<SCH_SYMBOL>& aSym,
                                           bool aHasPos,
                                           const VECTOR2I& aPosIU,
                                           const std::function<bool()>& aPermitted,
                                           const std::function<void( bool )>& aOnFinished )
{
    if( !aFrame || !aFrame->GetToolManager() || !aSym )
    {
        if( aOnFinished )
            aOnFinished( false );
        return;
    }

    TOOL_MANAGER* tm = aFrame->GetToolManager();
    SCH_DRAW_PANEL* canvas = aFrame->GetCanvas();
    KIGFX::VIEW* view = canvas ? canvas->GetView() : tm->GetView();
    KIGFX::VIEW_CONTROLS* vc = canvas ? canvas->GetViewControls() : nullptr;

    tm->RunAction( ACTIONS::cancelInteractive );
    tm->RunAction( ACTIONS::cancelInteractive );

    const VECTOR2I startPos = aHasPos ? aPosIU
                                      : ( view ? VECTOR2I( view->GetCenter() ) : VECTOR2I( 0, 0 ) );

    SCH_SYMBOL* sym = aSym.release();
    sym->SetPosition( startPos );

    if( vc )
        vc->SetCursorPosition( VECTOR2D( startPos ), false );

    tm->RunAction<SCH_ACTIONS::PLACE_SYMBOL_PARAMS>(
        SCH_ACTIONS::placeSymbol,
        SCH_ACTIONS::PLACE_SYMBOL_PARAMS{ sym, true, aPermitted, aOnFinished } );

    tm->PostAction( ACTIONS::refreshPreview );
    if( canvas )
        canvas->ForceRefresh();
}

inline std::string ExportNetlist( SCH_EDIT_FRAME* aFrame )
{
    if( !aFrame )
        return "";

    try
    {
        aFrame->Schematic().Hierarchy().AnnotatePowerSymbols();
        if( ADVANCED_CFG::GetCfg().m_IncrementalConnectivity )
            aFrame->RecalculateConnections( nullptr, GLOBAL_CLEANUP );

        NETLIST_EXPORTER_KICAD exporter( &aFrame->Schematic() );
        STRING_FORMATTER formatter;
        exporter.Format( &formatter, GNL_ALL | GNL_OPT_KICAD );
        return formatter.GetString();
    }
    catch( ... )
    {
        return "";
    }
}

#endif // KICAD_WEB_ENABLE_SCH

} // namespace kicad_web_placement_sync

#endif // KICAD_WEB_PLACEMENT_SYNC_H
